import { ByteReader } from "../../common/bytes.ts";
import type { Files, OpenFile } from "../files.ts";
import { announcedSize, entrySize, type LogEntry, readEntry } from "./entry.ts";

const EXTENSION = ".log";
export const DELETED = ".deleted";
/** Bytes that are read at once while looking for an entry. */
const SCAN_SIZE = 256 << 10;
const SMALLEST_READ = 4 << 10;

/** One file of a log. Entries are only added to the last one. */
export class LogSegment {
	readonly id: number;
	/** Number of the first entry, also while there is none. */
	readonly baseSn: number;
	readonly path: string;
	readonly #files: Files;
	#file: OpenFile | undefined;

	constructor(files: Files, folder: string, id: number, baseSn: number) {
		this.#files = files;
		this.id = id;
		this.baseSn = baseSn;
		this.path = `${folder}/${String(id).padStart(8, "0")}-${String(baseSn).padStart(20, "0")}${EXTENSION}`;
		if (!files.exists(this.path)) files.write(this.path, new Uint8Array(0));
	}

	/** The segment that a file name stands for. */
	static ofFile(files: Files, folder: string, name: string): LogSegment | undefined {
		const match = /^(\d+)-(\d+)\.log$/.exec(name);
		return match ? new LogSegment(files, folder, Number(match[1]), Number(match[2])) : undefined;
	}

	get #open(): OpenFile {
		this.#file ??= this.#files.open(this.path, "write");
		return this.#file;
	}

	get size(): number {
		return this.#open.size();
	}

	get modified(): number {
		return this.#files.modified(this.path);
	}

	append(bytes: Uint8Array): void {
		this.#open.append(bytes);
	}

	sync(): void {
		this.#file?.sync();
	}

	/** Undefined if it is done already. */
	syncLater(): Promise<void> | undefined {
		const file = this.#open;
		if (file.syncLater) return file.syncLater();
		file.sync();
		return undefined;
	}

	truncate(size: number): void {
		this.#open.truncate(size);
		this.#open.sync();
	}

	close(): void {
		this.#file?.close();
		this.#file = undefined;
	}

	remove(): void {
		this.close();
		// The first step cannot stop halfway, so that nobody takes what is left for a segment.
		this.#files.rename(this.path, this.path + DELETED);
		this.#files.remove(this.path + DELETED);
	}

	/** Reads entries from `position` on until they have at least `mostBytes`. There is at least one unless the file ends. */
	read(position: number, mostBytes: number): LogEntry[] {
		const file = this.#open;
		let input = new ByteReader(file.read(position, Math.max(mostBytes, SMALLEST_READ)));
		const size = announcedSize(input);
		if (size !== undefined && size > input.remaining) input = new ByteReader(file.read(position, size));
		const entries: LogEntry[] = [];
		while (entrySize(input) !== undefined) entries.push(readEntry(input));
		return entries;
	}

	/** Place of the entry `sn`, looked for from the entry at `position` on. */
	find(sn: number, position: number): number | undefined {
		let place = position;
		while (place < this.size) {
			const entries = this.read(place, SCAN_SIZE);
			if (entries.length === 0) return undefined;
			for (const entry of entries) {
				if (entry.sn === sn) return place;
				place += entry.size;
			}
		}
		return undefined;
	}

	/** The number of the entry at `position`, or undefined if there is no whole entry. */
	numberAt(position: number): number | undefined {
		return this.#wholeEntries(position).next().value?.sn;
	}

	/** Number of the entry that comes next and the place where whole entries end, looked for from an entry on. */
	end(sn: number, position: number): { nextSn: number; size: number } {
		let nextSn = sn;
		let size = position;
		for (const entry of this.#wholeEntries(position)) {
			if (entry.sn !== nextSn) break;
			nextSn++;
			size += entry.size;
		}
		return { nextSn, size };
	}

	/** Entries from `position` on until one is not complete or has something else in its place. */
	*#wholeEntries(position: number): Generator<LogEntry, undefined> {
		const file = this.#open;
		const { size } = this;
		let input = new ByteReader(new Uint8Array(0));
		for (let place = position; place < size; ) {
			const wanted = announcedSize(input);
			if (wanted === undefined || wanted > input.remaining) {
				if (wanted !== undefined && place + wanted > size) return;
				input = new ByteReader(file.read(place, Math.max(wanted ?? 0, SCAN_SIZE)));
				if (entrySize(input) === undefined && place + input.remaining >= size) return;
				continue;
			}
			let entry: LogEntry;
			try {
				entry = readEntry(input);
			} catch {
				return;
			}
			yield entry;
			place += entry.size;
		}
	}
}
