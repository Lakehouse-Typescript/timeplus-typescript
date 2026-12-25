import { DbError, toDbError } from "../../../common/errors.ts";
import { fullPath } from "../../full-path.ts";
import type { PlaceConfig } from "../config.ts";
import { Disk, type DiskKind } from "../disk.ts";
import { FolderFiles } from "../folder-files.ts";
import { checkDisk, readLocalPath } from "../local.ts";
import { type DiskPlace, registerDiskType } from "../types.ts";
import { CachedStorage, FileCache, readCacheSettings } from "./cache.ts";
import { Objects } from "./contents.ts";
import { Journal } from "./journal.ts";
import { LocalStorage } from "./local-storage.ts";
import { NamedFiles } from "./named-files.ts";
import { PlainFiles } from "./plain-files.ts";
import { startJournal } from "./restore.ts";
import { readS3 } from "./s3-config.ts";
import type { ObjectStorage } from "./storage.ts";
import { WebStorage } from "./web-storage.ts";

/** Disks whose files are objects of some storage. */

interface ObjectDiskOptions {
	readonly name: string;
	readonly path: string;
	readonly kind: DiskKind;
	readonly files: NamedFiles | PlainFiles;
	readonly cache?: FileCache | undefined;
}

export class ObjectDisk extends Disk {
	declare readonly files: NamedFiles | PlainFiles;
	/** Keeps copies of what was read from far away. */
	readonly fileCache: FileCache | undefined;

	constructor({ cache, ...options }: ObjectDiskOptions) {
		super(options);
		this.fileCache = cache;
	}

	override onFreeze(backup: string): void {
		if (this.files instanceof NamedFiles) this.files.onFreeze(backup);
	}

	/** The same files, read through a cache. */
	withCache(name: string, cache: FileCache, place: DiskPlace): ObjectDisk {
		const files = this.files.with(objectsOf(name, new CachedStorage(this.files.storage, cache), place));
		return new ObjectDisk({ name, path: this.path, kind: { ...this.kind, cache: cache.settings.path }, files, cache });
	}
}

const wrong = (message: string): DbError => new DbError("BAD_ARGUMENTS", message);

function objectsOf(name: string, storage: ObjectStorage, { log }: DiskPlace): Objects {
	return new Objects({
		storage,
		onError: (error) => log("warning", `Objects of disk ${name} could not be removed: ${toDbError(error).display()}`),
	});
}

function readWeb(name: string, config: PlaceConfig, place: DiskPlace): WebStorage {
	if (!place.web) throw new DbError("NOT_IMPLEMENTED", `Disk ${name} needs requests to other servers, which are switched off here`);
	if (!config.has("endpoint")) throw new DbError("POCO_EXCEPTION", `Not found: ${name}.endpoint`);
	const url = place.expand(config.string("endpoint"));
	if (!url.endsWith("/")) throw wrong(`URI must end with '/', but '${url}' doesn't.`);
	if (!URL.canParse(url)) throw wrong(`Bad URI: \`${url}\`. Error: Syntax error`);
	return new WebStorage(place.web, url);
}

function readPlain(type: string, config: PlaceConfig): void {
	if (config.bool("send_metadata")) throw wrong(`${type} does not supports send_metadata`);
}

interface StorageType {
	/** Where the names of files are kept, if the configuration does not say. */
	readonly metadata: string;
	read(name: string, config: PlaceConfig, place: DiskPlace): ObjectStorage;
}

const readLocal = (name: string, config: PlaceConfig, place: DiskPlace): LocalStorage => {
	const path = readLocalPath(name, config, place);
	return new LocalStorage(place.open(path), path);
};

const local: StorageType = { metadata: "local", read: readLocal };

const storageTypes: Readonly<Record<string, StorageType>> = {
	s3: { metadata: "local", read: readS3 },
	s3_plain: {
		metadata: "plain",
		read: (name, config, place) => {
			readPlain("s3_plain", config);
			return readS3(name, config, place);
		},
	},
	s3_plain_rewritable: {
		metadata: "plain_rewritable",
		read: (name, config, place) => {
			readPlain("s3_plain_rewritable", config);
			return readS3(name, config, place);
		},
	},
	web: { metadata: "web", read: readWeb },
	local_blob_storage: local,
	local,
};

/** Opens the files of a disk, whose names are kept in one of several ways. */
async function openFiles(
	name: string,
	metadata: string,
	config: PlaceConfig,
	objects: Objects,
	place: DiskPlace,
): Promise<ObjectDiskOptions> {
	const { storage } = objects;
	const kind = { type: "ObjectStorage", storage: storage.kind, remote: true } as const;
	switch (metadata) {
		case "local": {
			const path = config.string("metadata_path");
			const names = path === "" ? new FolderFiles(place.files, `disks/${name}`) : place.open(path);
			const journal = config.bool("send_metadata") ? new Journal(storage.prefix, place.hostName) : undefined;
			const files = new NamedFiles(names, objects, config.string("key_compatibility_prefix", storage.prefix), journal);
			return { name, path: path === "" ? fullPath(files, "") : path, kind: { ...kind, metadata: "Local" }, files };
		}
		case "plain": {
			const files = new PlainFiles({ root: storage.prefix, objects });
			return { name, path: storage.prefix, kind: { ...kind, metadata: "Plain", writeOnce: true }, files };
		}
		case "plain_rewritable": {
			if (storage.kind !== "S3") {
				throw new DbError("NOT_IMPLEMENTED", "plain_rewritable metadata storage support is implemented only for S3");
			}
			const files = new PlainFiles({ root: storage.prefix, objects, movable: true });
			await files.load();
			return { name, path: storage.prefix, kind: { ...kind, metadata: "PlainRewritable" }, files };
		}
		case "web": {
			const files = new PlainFiles({ root: "", objects, readOnly: true });
			return { name, path: "", kind: { ...kind, metadata: "StaticWeb", readOnly: true }, files };
		}
	}
	throw new DbError("UNKNOWN_ELEMENT_IN_CONFIG", `MetadataStorageFactory: unknown metadata storage type: ${metadata}`);
}

async function makeObjectDisk(name: string, config: PlaceConfig, place: DiskPlace): Promise<Disk> {
	const skipsCheck = config.bool("skip_access_check");
	const type = config.string("object_storage_type", config.string("type"));
	const storageType = Object.hasOwn(storageTypes, type) ? storageTypes[type] : undefined;
	if (!storageType) throw new DbError("UNKNOWN_ELEMENT_IN_CONFIG", `ObjectStorageFactory: unknown object storage type: ${type}`);
	const objects = objectsOf(name, storageType.read(name, config, place), place);
	const metadata = config.string("metadata_type", storageType.metadata);
	const disk = new ObjectDisk(await openFiles(name, metadata, config, objects, place));
	if (!skipsCheck && !disk.kind.readOnly) await checkDisk(disk);
	const { files } = disk;
	if (files instanceof NamedFiles && files.journal) await startJournal({ name, files, journal: files.journal, log: place.log });
	return disk;
}

for (const type of ["object_storage", "s3", "s3_plain", "s3_plain_rewritable", "web", "local_blob_storage"]) {
	registerDiskType(type, makeObjectDisk);
}

/** Another disk whose objects are kept on this machine once they have been read. */
registerDiskType("cache", (name, config, place) => {
	const inner = config.string("disk");
	if (inner === "") throw wrong("Disk Cache requires `disk` field in config");
	const disk = place.disks.get(inner);
	if (!disk) {
		const reason = "there is no such disk (it should be initialized before cache disk)";
		throw wrong(`Cannot wrap disk \`${inner}\` with cache layer \`${name}\`: ${reason}`);
	}
	const settings = readCacheSettings(config);
	if (!(disk instanceof ObjectDisk)) throw wrong("Cached disk is allowed only on top of object storage");
	return disk.withCache(name, new FileCache(name, settings, place.openCache(settings.path)), place);
});
