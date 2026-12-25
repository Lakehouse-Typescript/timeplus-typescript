import type { ByteReader, ByteWriter } from "../../common/bytes.ts";
import { type KeyRange, loadRanges, saveRanges } from "./key-range.ts";

/** `write_buffer_size=64M;level0_file_num_compaction_trigger=1`: the options of RocksDB that decide when old entries are forgotten. */
interface FileOptions {
	/** Bytes that are gathered before a file is written. */
	readonly bufferBytes: number;
	/** When there are so many files, they are put together, and only what is still good is kept. */
	readonly mostFiles: number;
}

const defaults: FileOptions = { bufferBytes: 64 * 2 ** 20, mostFiles: 4 };
/** RocksDB takes no smaller buffers. */
const LEAST_BYTES = 64 * 2 ** 10;

const units = new Map([
	["", 1],
	["k", 2 ** 10],
	["m", 2 ** 20],
	["g", 2 ** 30],
	["t", 2 ** 40],
]);

/** Reads the setting `kv_options`. If RocksDB could not read a value, none of them counts. */
export function fileOptions(text: string): FileOptions {
	const found = new Map(
		text.split(";").flatMap((part) => (part.includes("=") ? [part.split("=", 2).map((side) => side.trim())] : [])) as [string, string][],
	);
	let isGood = true;
	const valueOf = (name: string, fallback: number): number => {
		const value = found.get(name);
		if (value === undefined) return fallback;
		const [, digits, unit] = /^(\d+)([kmgt]?)/i.exec(value) ?? [];
		if (!digits) isGood = false;
		return Number(digits) * units.get((unit ?? "").toLowerCase())!;
	};
	const bufferBytes = Math.max(valueOf("write_buffer_size", defaults.bufferBytes), LEAST_BYTES);
	const mostFiles = Math.max(valueOf("level0_file_num_compaction_trigger", defaults.mostFiles), 1);
	if (!isGood) return defaults;
	return { bufferBytes, mostFiles: found.get("disable_auto_compactions") === "true" ? Number.POSITIVE_INFINITY : mostFiles };
}

/** The buffers of tables that share a RocksDB: when one of them is full, all of them become files. */
export class Buffers {
	readonly options: FileOptions;
	readonly #tables = new Set<Expiry>();
	#isFull = false;

	/** `text` is the setting `kv_options`. */
	constructor(text: string) {
		this.options = fileOptions(text);
	}

	add(table: Expiry): void {
		this.#tables.add(table);
	}

	remove(table: Expiry): void {
		this.#tables.delete(table);
	}

	/** Notes how many bytes a table has gathered. */
	note(bytes: number): void {
		if (bytes >= this.options.bufferBytes) this.#isFull = true;
	}

	/** To be called before rows are written: only then RocksDB looks whether the rows before them have filled a buffer. */
	empty(): void {
		if (!this.#isFull) return;
		this.#isFull = false;
		for (const table of this.#tables) table.flush();
	}
}

/**
 * Says which states that were moved out of memory are too old. Proton does not look at the age when it reads a state: RocksDB drops old
 * ones when it puts the files of a table together, which happens after so many files, and a file is written when a buffer is full or a
 * checkpoint is made. So this knows the files that RocksDB would have.
 */
export class Expiry {
	readonly #buffers: Buffers;
	/** Seconds that a state is good for after it was written; 0 is forever. */
	readonly #lifetime: number;
	readonly #now: () => number;
	#buffered = 0;
	/** The keys of what was written since the last file. */
	#range: KeyRange | undefined;
	/** Files that were not put together with others, the oldest first. */
	#files: KeyRange[] = [];
	/** The others. Their keys do not overlap. */
	#joined: KeyRange[] = [];
	/** What was written in this second or before is forgotten. */
	limit = -1;

	constructor(buffers: Buffers, lifetime: number, now: () => number) {
		this.#buffers = buffers;
		this.#lifetime = lifetime;
		this.#now = now;
		buffers.add(this);
	}

	/** The time that states get when they are written, in seconds since 1970. */
	get time(): number {
		return Math.floor(this.#now() / 1000);
	}

	isOver(written: number): boolean {
		return written <= this.limit;
	}

	/** Notes that so many bytes were written for keys of this range. */
	write(bytes: number, range: KeyRange): void {
		this.#buffered += bytes;
		this.#range = range.with(this.#range);
		this.#buffers.note(this.#buffered);
	}

	/** Makes a file of what was written, and of keys that come from elsewhere. */
	flush(more?: KeyRange): void {
		const range = more?.with(this.#range) ?? this.#range;
		if (!range) return;
		this.#buffered = 0;
		this.#range = undefined;
		this.#files.push(range);
		this.#joinAll();
	}

	#joinAll(): void {
		while (this.#files.length >= this.#buffers.options.mostFiles) this.#join();
	}

	/** Puts the oldest file together with all that have keys in its range. If there are none, it is only moved, with all that is old in it. */
	#join(): void {
		let range = this.#files.shift()!;
		let count = 1;
		const take = (files: KeyRange[]): KeyRange[] => {
			const others = files.filter((file) => !file.overlaps(range));
			for (const file of files) if (!others.includes(file)) range = file.with(range);
			count += files.length - others.length;
			return others.length < files.length ? take(others) : files;
		};
		this.#files = take(this.#files);
		this.#joined = take(this.#joined);
		this.#joined.push(range);
		if (count > 1 && this.#lifetime > 0) this.limit = Math.max(this.limit, this.time - this.#lifetime);
	}

	/** The number of files that wait for others. */
	get files(): number {
		return this.#files.length;
	}

	save(output: ByteWriter): void {
		for (const files of [this.#files, this.#joined]) saveRanges(output, files);
	}

	/** Goes on with the files of a checkpoint. */
	load(input: ByteReader): void {
		[this.#buffered, this.#range] = [0, undefined];
		[this.#files, this.#joined] = [loadRanges(input), loadRanges(input)];
		this.#joinAll();
	}

	close(): void {
		this.#buffers.remove(this);
	}
}
