import { bytesToString, stringToBytes } from "../../../common/bstr.ts";
import { DbError } from "../../../common/errors.ts";
import { type Journal, OPERATIONS, readKey, SCHEMA_VERSION, SCHEMA_VERSION_OBJECT } from "./journal.ts";
import type { NamedFiles } from "./named-files.ts";
import type { Attributes, ObjectStorage } from "./storage.ts";

/** Makes the small files of a disk again out of what its objects say, see {@link Journal}. */

/** A file with this name on the disk asks for it, and says what is to be restored. */
const RESTORE = "restore";
/** Folders with the data of tables. */
const roots = ["data", "store"];
/** So many requests are made at the same time. */
const parallel = 16;

export interface RestoreOptions {
	readonly name: string;
	readonly files: NamedFiles;
	readonly journal: Journal;
	log(level: "warning" | "information", message: string): void;
}

interface Wanted {
	/** Later changes are left out. */
	revision: number;
	bucket: string;
	path: string;
	/** Parts do not come back into their tables but into the folders `detached`. */
	isDetached: boolean;
}

/** Prepares a disk: restores it if somebody wants that, and finds out how far its journal goes. */
export async function startJournal(options: RestoreOptions): Promise<void> {
	const { name, files, journal, log } = options;
	const { storage } = files;
	if (files.exists(RESTORE)) {
		try {
			await restore(options);
		} catch (error) {
			log("warning", `Failed to restore disk ${name}`);
			throw error;
		}
	}
	if ((await schemaVersion(storage, storage.prefix)) < SCHEMA_VERSION) await label(options);
	journal.revision = await lastRevision(storage);
	log("information", `Found last revision number ${journal.revision} for disk ${name}`);
}

async function schemaVersion(storage: ObjectStorage, prefix: string): Promise<number> {
	const key = `${prefix}${SCHEMA_VERSION_OBJECT}`;
	const found = await storage.about(key);
	return found ? Number.parseInt(bytesToString(await storage.read({ key, size: found.size }, 0, found.size)), 10) || 0 : 0;
}

const saveVersion = (storage: ObjectStorage): void | Promise<void> =>
	storage.write(`${storage.prefix}${SCHEMA_VERSION_OBJECT}`, stringToBytes(String(SCHEMA_VERSION)));

/** Lets the objects of a disk that had no journal say which files they belong to. */
async function label({ name, files, log }: RestoreOptions): Promise<void> {
	const { storage } = files;
	log("information", `Start migration to restorable schema for disk ${name}`);
	const all = roots.flatMap((root) => files.filesIn(root)).flatMap((path) => files.objectsOf(path).map(({ key }) => ({ path, key })));
	await inParallel(all, ({ path, key }) => storage.copy(key, key, { attributes: { path } }));
	await saveVersion(storage);
}

/** Finds the highest number bit by bit. */
async function lastRevision(storage: ObjectStorage): Promise<number> {
	let bits = "";
	while (bits.length < 64) {
		const starts = ["r", `${OPERATIONS}r`].map((start) => storage.has(`${storage.prefix}${start}${bits}1`));
		bits += (await Promise.all(starts)).includes(true) ? "1" : "0";
	}
	return Number.parseInt(bits, 2);
}

/** Does something with all of a list and gives the results in the same order. */
async function inParallel<Item, Result>(items: readonly Item[], work: (item: Item) => Result | Promise<Result>): Promise<Result[]> {
	const results: Result[] = [];
	let next = 0;
	const run = async (): Promise<void> => {
		while (next < items.length) {
			const at = next++;
			results[at] = await work(items[at]!);
		}
	};
	await Promise.all(Array.from({ length: Math.min(parallel, items.length) }, run));
	return results;
}

function readWanted(text: string, usual: Wanted): Wanted {
	const wanted = { ...usual };
	const known = new Set<string>();
	const lines = text.split("\n");
	if (lines.at(-1) === "") lines.pop();
	for (const line of lines) {
		const [, key, value = ""] = /^([^=]+)=(.*)$/s.exec(line) ?? [];
		if (key === undefined) throw new DbError("UNKNOWN_FORMAT", `Invalid property ${line} in restore file`);
		if (known.has(key)) throw new DbError("UNKNOWN_FORMAT", `Property key duplication ${key} in restore file`);
		known.add(key);
		if (key === "revision") wanted.revision = Number.parseInt(value, 10) || Number.POSITIVE_INFINITY;
		else if (key === "source_bucket" || key === "source_namespace") wanted.bucket = value;
		else if (key === "source_path") wanted.path = value;
		else if (key === "detached") wanted.isDetached = value === "true";
		else throw new DbError("UNKNOWN_FORMAT", `Unknown key ${key} in restore file`);
	}
	if (!wanted.path.endsWith("/")) wanted.path += "/";
	return wanted;
}

const wrong = (message: string): DbError => new DbError("BAD_ARGUMENTS", message);

async function restore({ name, files, journal, log }: RestoreOptions): Promise<void> {
	const { storage } = files;
	const { prefix, bucket } = storage;
	const usual = { revision: Number.POSITIVE_INFINITY, bucket, path: prefix, isDetached: false };
	const wanted = readWanted(bytesToString(files.readName(RESTORE)), usual);
	const isElsewhere = wanted.bucket !== bucket || wanted.path !== prefix;
	if (!isElsewhere && wanted.revision !== Number.POSITIVE_INFINITY) {
		throw wrong("Restoring to the same bucket and path is allowed if revision is latest (0)");
	}
	if (wanted.bucket === bucket && isElsewhere && prefix.startsWith(wanted.path)) {
		throw wrong("Restoring to the same bucket is allowed only if source path is not a sub-path of configured path in S3 disk");
	}
	const source = wanted.bucket === bucket ? storage : storage.ofBucket(wanted.bucket);
	log("information", `Starting to restore disk ${name}. Source path: ${wanted.path}`);
	if ((await schemaVersion(source, wanted.path)) < SCHEMA_VERSION) throw wrong("Source bucket doesn't have restorable schema.");
	for (const root of roots) {
		if (wanted.path === prefix) files.forget(root);
		else files.remove(root);
	}
	await files.settle("");
	await restoreFiles(files, source, wanted, isElsewhere, log);
	await restoreOperations(files, source, wanted, isElsewhere ? journal : undefined, log);
	files.forget(RESTORE);
	await files.settle("");
	await saveVersion(storage);
	log("information", `Restore disk ${name} finished`);
}

type Log = RestoreOptions["log"];

async function restoreFiles(files: NamedFiles, source: ObjectStorage, wanted: Wanted, isElsewhere: boolean, log: Log): Promise<void> {
	const { storage } = files;
	const all = await source.list(wanted.path);
	const some = all.filter(({ key }) => !key.includes(`/${OPERATIONS}`) && readKey(key).revision <= wanted.revision);
	const found = await inParallel(some, async ({ key }) => {
		const about = await source.about(key);
		const path = about?.attributes?.path;
		if (!about || path === undefined) {
			if (about?.attributes) log("warning", `Skip key ${key} because it doesn't have 'path' in metadata`);
			return undefined;
		}
		const own = storage.prefix + key.slice(wanted.path.length);
		if (isElsewhere) await storage.copy(key, own, { source });
		return { path, object: { key: own, size: about.size } };
	});
	for (const file of found) {
		if (file) files.restoreObject(file.path, file.object);
	}
}

const withSlash = (path: string): string => (path.endsWith("/") ? path : `${path}/`);
const withoutSlash = (path: string): string => path.replace(/\/$/, "");

/** Renames and links the files as it was done before. `journal` is there if that has to be written down once more. */
async function restoreOperations(
	files: NamedFiles,
	source: ObjectStorage,
	{ path: prefix, revision: last, isDetached }: Wanted,
	journal: Journal | undefined,
	log: Log,
): Promise<void> {
	const operations: { readonly revision: number; readonly operation: string; readonly key: string }[] = [];
	// The keys are in the order of their numbers.
	for (const { key } of await source.list(prefix + OPERATIONS)) {
		const { revision, operation } = readKey(key);
		if (revision > last) break;
		if (revision === 0) log("warning", `Skip key ${key} with unknown revision`);
		else operations.push({ revision, operation, key });
	}
	const details = await inParallel(operations, async ({ key }): Promise<Attributes> => (await source.about(key))?.attributes ?? {});
	/** Folders that were given their names last. */
	const renamed = new Set<string>();
	for (const [i, { revision, operation }] of operations.entries()) {
		const { from_path: from = "", to_path: to = "", src_path: linked = "", dst_path: link = "" } = details[i]!;
		if (journal) journal.revision = revision - 1;
		if (operation === "rename" && files.exists(withoutSlash(from))) {
			files.moveAgain(withoutSlash(from), withoutSlash(to), journal !== undefined);
			if (!isDetached || !files.isFolder(withoutSlash(to))) continue;
			renamed.delete(withSlash(from));
			renamed.add(withSlash(to));
		} else if (operation === "hardlink" && files.exists(linked)) files.link(linked, link, journal !== undefined);
	}
	if (isDetached) for (const path of renamed) detach(files, withoutSlash(path));
}

/** Parts that were not finished have such names. Nobody could do anything with them. */
const unfinished = /^(tmp_|delete_tmp_|attaching_|deleting_)/;

function detach(files: NamedFiles, path: string): void {
	const at = path.lastIndexOf("/");
	const name = path.slice(at + 1);
	if (`${path}/`.includes("/detached/") || unfinished.test(name) || !files.exists(path)) return;
	const target = `${path.slice(0, at)}/detached/${name}`;
	files.remove(target);
	files.rename(path, target, false);
}
