/**
 * Files for what queries do not keep in memory: parts of a sort, states of an aggregation. A file has no name in its folder once it is
 * open, so nothing of it stays, however the query or the program ends.
 */
import { ByteReader, ByteWriter } from "../common/bytes.ts";
import {
	appendCompressedBlock,
	blockSize,
	checkedContentSize,
	DEFAULT_BLOCK_SIZE,
	decompressBlockInto,
} from "../common/compression/blocks.ts";
import { type CompressionCodec, defaultCodec } from "../common/compression/index.ts";
import type { EventCounters } from "../common/counters.ts";
import { DbError } from "../common/errors.ts";
import type { Settings } from "../common/settings.ts";
import { randomUuid } from "../common/uuid.ts";
import { Disk } from "./disks/disk.ts";
import type { Disks } from "./disks/disks.ts";
import { Volume } from "./disks/policy.ts";
import type { Files, OpenFile } from "./files.ts";

/** What the data is of, as events and metrics have it. */
export type TemporaryPurpose = "Sort" | "Aggregation" | "Join";

/** Bytes in files at the same time: of a server, of a user, of a query or of one step of it. */
class Usage {
	readonly #limit: number;
	readonly #parent: Usage | undefined;
	#bytes = 0;

	/** A limit of 0 is none. */
	constructor(limit: number, parent?: Usage) {
		this.#limit = limit;
		this.#parent = parent;
	}

	get bytes(): number {
		return this.#bytes;
	}

	/** Throws if this would be more than is allowed. */
	take(bytes: number): void {
		this.check(bytes);
		this.add(bytes);
	}

	give(bytes: number): void {
		this.add(-bytes);
	}

	private check(bytes: number): void {
		this.#parent?.check(bytes);
		const wanted = this.#bytes + bytes;
		if (this.#limit > 0 && wanted > this.#limit) {
			throw new DbError(
				"TOO_MANY_ROWS_OR_BYTES",
				`Limit for temporary files size exceeded (would consume ${wanted} / ${this.#limit} bytes)`,
			);
		}
	}

	private add(bytes: number): void {
		this.#parent?.add(bytes);
		this.#bytes += bytes;
	}
}

/** A file that has lost its name, so that it is gone when it is closed. */
export interface UnnamedFile extends Pick<OpenFile, "append" | "read"> {
	/** Where it was made. */
	readonly path: string;
	/** To be called once. */
	close(): void;
}

/** A block in a file. */
interface Place {
	readonly at: number;
	/** Bytes in the file. */
	readonly packed: number;
	/** Bytes before they were compressed. */
	readonly size: number;
	readonly rows: number;
}

/** Bytes on their way to a file, shared by all files of a step. */
interface Buffers {
	readonly plain: ByteWriter;
	readonly packed: ByteWriter;
}

/** Rows as they come out of a file. */
export interface TemporaryBlock {
	readonly input: ByteReader;
	readonly rows: number;
}

/** Blocks in a file. They are written first and then read. */
export class TemporaryFile {
	/** Where the file was made. */
	readonly path: string;
	readonly #file: UnnamedFile;
	readonly #buffers: Buffers;
	readonly #usage: Usage;
	readonly #codec: CompressionCodec;
	readonly #onClose: () => void;
	readonly #blocks: Place[] = [];
	#next = 0;
	#isOpen = true;
	/** Bytes in the file. */
	packed = 0;
	/** Bytes before they were compressed. */
	size = 0;
	/** Rows that were not read yet. */
	rows = 0;

	constructor(file: UnnamedFile, buffers: Buffers, usage: Usage, codec: CompressionCodec, onClose: () => void) {
		this.path = file.path;
		this.#file = file;
		this.#buffers = buffers;
		this.#usage = usage;
		this.#codec = codec;
		this.#onClose = onClose;
	}

	/** Rows of each block. */
	get blocks(): number[] {
		return this.#blocks.map(({ rows }) => rows);
	}

	/** Adds a block of rows that `fill` writes. */
	write(rows: number, fill: (output: ByteWriter) => void): void {
		const { plain, packed } = this.#buffers;
		plain.clear();
		packed.clear();
		fill(plain);
		const size = plain.length;
		for (let at = 0; at < size; at += DEFAULT_BLOCK_SIZE) {
			appendCompressedBlock(packed, this.#codec, plain.bytes, at, Math.min(at + DEFAULT_BLOCK_SIZE, size));
		}
		this.#usage.take(packed.length);
		this.#blocks.push({ at: this.packed, packed: packed.length, size, rows });
		this.packed += packed.length;
		this.size += size;
		this.rows += rows;
		this.#file.append(packed.view());
	}

	/** The next block; nothing at the end, when the file is closed. */
	read(): TemporaryBlock | undefined {
		const block = this.at(this.#next++);
		if (block) this.rows -= block.rows;
		else this.close();
		return block;
	}

	/** One of the blocks, as often as it is asked for; nothing if there is none or if the file was closed. */
	at(index: number): TemporaryBlock | undefined {
		const place = this.#isOpen ? this.#blocks[index] : undefined;
		if (!place) return undefined;
		const packed = this.#file.read(place.at, place.packed);
		const plain = new Uint8Array(place.size);
		for (let at = 0, size = 0; size < plain.length; at += blockSize(packed, at)!) {
			checkedContentSize(packed, at);
			size = decompressBlockInto(packed, at, plain, size);
		}
		return { input: new ByteReader(plain), rows: place.rows };
	}

	close(): void {
		if (!this.#isOpen) return;
		this.#isOpen = false;
		this.rows = 0;
		this.#file.close();
		this.#usage.give(this.packed);
		this.#onClose();
	}
}

/** The query that asks for files. */
export interface TemporaryUser {
	readonly currentUser: string;
	readonly settings: Settings;
	readonly counters: EventCounters;
	readonly engine: { readonly settings: Settings };
	/** Has something closed when the query ends. */
	onEnd(close: () => void): void;
}

/** All files of one step of a query. */
export class TemporaryData {
	readonly #storage: TemporaryStorage;
	readonly #purpose: TemporaryPurpose;
	readonly #usage: Usage;
	readonly #counters: EventCounters;
	readonly #keepFree: number;
	readonly #buffers: Buffers = { plain: new ByteWriter(4096), packed: new ByteWriter(4096) };
	readonly #open = new Set<{ close(): void }>();
	#closed = false;

	constructor(storage: TemporaryStorage, purpose: TemporaryPurpose, usage: Usage, { counters, settings }: TemporaryUser) {
		this.#storage = storage;
		this.#purpose = purpose;
		this.#usage = new Usage(0, usage);
		this.#counters = counters;
		this.#keepFree = settings.number("min_free_disk_space_for_temporary_data");
	}

	/** Makes a file for about so many bytes. */
	create(bytes: number, codec = defaultCodec): TemporaryFile {
		if (this.#closed) throw new DbError("QUERY_WAS_CANCELLED", "Query was cancelled");
		const file = this.#storage.open(`For${this.#purpose}`, bytes + this.#keepFree);
		this.#counters.add("ExternalProcessingFilesTotal");
		const made = new TemporaryFile(file, this.#buffers, this.#usage, codec, () => this.#open.delete(made));
		this.#open.add(made);
		return made;
	}

	/** Makes a file for about so many bytes, for whoever finds the way in it alone. */
	open(bytes: number): UnnamedFile {
		if (this.#closed) throw new DbError("QUERY_WAS_CANCELLED", "Query was cancelled");
		const file = this.#storage.open(`For${this.#purpose}`, bytes + this.#keepFree);
		const usage = this.#usage;
		let size = 0;
		const made: UnnamedFile = {
			path: file.path,
			append(added) {
				usage.take(added.length);
				size += added.length;
				file.append(added);
			},
			read: (offset, length) => file.read(offset, length),
			close: () => {
				if (!this.#open.delete(made)) return;
				file.close();
				usage.give(size);
			},
		};
		this.#open.add(made);
		return made;
	}

	/** Notes more files than there are, for data that has several files in Proton. */
	countFiles(count: number): void {
		this.#counters.add("ExternalProcessingFilesTotal", count);
	}

	/** Notes that all of a file is written. */
	countWritten({ packed, size }: Pick<TemporaryFile, "packed" | "size">): void {
		const purpose = this.#purpose;
		this.#counters.add(`External${purpose}WritePart`);
		this.#counters.add(`External${purpose}CompressedBytes`, packed);
		this.#counters.add(`External${purpose}UncompressedBytes`, size);
		this.#counters.add("ExternalProcessingCompressedBytesTotal", packed);
		this.#counters.add("ExternalProcessingUncompressedBytesTotal", size);
	}

	/** Notes that the files are going to be put together. */
	countMerge(): void {
		this.#counters.add(`External${this.#purpose}Merge`);
	}

	log(level: "information" | "debug", source: string, message: string): void {
		this.#storage.log(level, source, message);
	}

	/** Removes all files. Reading them gives nothing from then on. */
	close(): void {
		this.#closed = true;
		for (const file of [...this.#open]) file.close();
	}
}

export interface TemporaryStorageOptions {
	/** The folder for files, `tmp_path`. */
	readonly files: Files;
	/** The name of a policy whose disks are taken instead, `tmp_policy`. */
	readonly policy?: string | undefined;
	/** The name of a disk whose cache has the folder, `temporary_data_in_cache`. */
	readonly cache?: string | undefined;
	/** Bytes for all queries together; 0 is no limit. */
	readonly limit?: number;
}

type Log = (level: "information" | "debug", source: string, message: string) => void;

/** Where an engine puts files for its queries. */
export class TemporaryStorage {
	readonly #options: TemporaryStorageOptions;
	readonly #usage: Usage;
	readonly #users = new Map<string, Usage>();
	readonly #queries = new WeakMap<TemporaryUser, Usage>();
	readonly log: Log;
	/** How many files there are, by the names in `system.metrics`. */
	readonly counts = new Map<string, number>();
	#volume: Volume;

	constructor(options: TemporaryStorageOptions, log: Log) {
		this.#options = options;
		this.#usage = new Usage(options.limit ?? 0);
		this.log = log;
		this.#volume = volumeOf(options.files);
		this.#clear();
	}

	/** Removes files that still had their names when a program ended all of a sudden. */
	#clear(): void {
		for (const { files } of this.#volume.disks) {
			for (const name of files.list("")) {
				if (!/^tmp[0-9a-f]{32}$/.test(name) || files.isFolder(name)) continue;
				this.log("debug", "Context", `Removing old temporary file ${pathOf(files, name)}`);
				files.remove(name);
			}
		}
	}

	/** Takes the disks that the configuration names. They must have been loaded. */
	useDisks(disks: Disks): void {
		const { policy, cache } = this.#options;
		if (policy) {
			const { volumes } = disks.policy(policy);
			if (volumes.length !== 1) {
				throw new DbError(
					"NO_ELEMENTS_IN_CONFIG",
					`Policy '${policy}' is used temporary files, such policy should have exactly one volume`,
				);
			}
			for (const { name, kind } of volumes[0]!.disks) {
				if (kind.type === "Local" && !kind.encrypted) continue;
				throw new DbError("NO_ELEMENTS_IN_CONFIG", `Disk '${name}' (${kind.type}) is not local and can't be used for temporary files`);
			}
			this.#volume = volumes[0]!;
			this.#clear();
		} else if (cache) {
			const disk = disks.find(cache);
			if (!disk) throw new DbError("NO_ELEMENTS_IN_CONFIG", `Disk '${cache}' is not found`);
			if (!disk.kind.cache) throw new DbError("NO_ELEMENTS_IN_CONFIG", `Cache '${cache}' is not found`);
			this.#volume = volumeOf(disks.openFolder(disk.kind.cache));
		}
	}

	/** Bytes in all files. */
	get bytes(): number {
		return this.#usage.bytes;
	}

	/** Makes a file on a disk that has so many bytes left. The purpose is the end of a name in `system.metrics`. */
	open(purpose: `For${TemporaryPurpose}` | "Unknown", bytes = 0): UnnamedFile {
		const reservation = this.#volume.reserve(bytes);
		if (!reservation) throw new DbError("NOT_ENOUGH_SPACE", "Not enough space on temporary disk");
		// Proton holds on to the space only until the file is made, too.
		reservation.release();
		const { files } = reservation.disk;
		const name = `tmp${randomUuid().replaceAll("-", "")}`;
		const file = files.open(name, "write");
		files.remove(name);
		const metric = `TemporaryFiles${purpose}`;
		this.#count(metric, 1);
		return {
			path: pathOf(files, name),
			append: (bytes) => file.append(bytes),
			read: (offset, length) => file.read(offset, length),
			close: () => {
				file.close();
				this.#count(metric, -1);
			},
		};
	}

	#count(metric: string, change: number): void {
		for (const name of [metric, "TotalTemporaryFiles"]) this.counts.set(name, (this.counts.get(name) ?? 0) + change);
	}

	/** Files for one step of a query. */
	for(query: TemporaryUser, purpose: TemporaryPurpose): TemporaryData {
		let usage = this.#queries.get(query);
		if (!usage) {
			usage = new Usage(query.settings.number("max_temp_data_on_disk_size_for_query"), this.#userOf(query));
			this.#queries.set(query, usage);
		}
		const data = new TemporaryData(this, purpose, usage, query);
		query.onEnd(() => data.close());
		return data;
	}

	/** The limit of a user is the one that counted when the user came first, as in Proton. */
	#userOf({ currentUser, engine }: TemporaryUser): Usage {
		let user = this.#users.get(currentUser);
		if (!user) {
			user = new Usage(engine.settings.number("max_temp_data_on_disk_size_for_user"), this.#usage);
			this.#users.set(currentUser, user);
		}
		return user;
	}
}

const pathOf = ({ root }: Files, name: string): string => `${root?.replace(/\/*$/, "/") ?? ""}${name}`;

/** The place for a server that names no policy. */
function volumeOf(files: Files): Volume {
	const name = "_tmp_default";
	return new Volume({ name, disks: [new Disk({ name, files, path: files.root ?? "", kind: { type: "Local" } })] });
}
