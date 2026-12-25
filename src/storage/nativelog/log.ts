import { DbError } from "../../common/errors.ts";
import type { Files } from "../files.ts";
import { EARLIEST_SN, encodeEntry, FIRST_SN, LATEST_SN, type LogEntry } from "./entry.ts";
import type { LogRecord } from "./record.ts";
import { DELETED, LogSegment } from "./segment.ts";
import { SequenceIndex } from "./sequence-index.ts";

export interface LogOptions {
	/** A new file is started when one would become larger. */
	segmentSize: number;
	maxEntrySize: number;
	/** Files are removed while the log is larger. 0 is no limit. */
	retentionSize: number;
	/** Files are removed when they are older. 0 is no limit. */
	retentionMs: number;
	/** Nothing is removed below this size. */
	minSizeToKeep: number;
	/** Places of entries are written down each time that this much was added. */
	indexIntervalBytes: number;
	/**
	 * What was written is made to survive a crash of the machine when there are so many entries or bytes of it, or when it is so old.
	 * With 1 entry nobody gets an answer before that; otherwise nobody waits. A crash of the process alone loses nothing. 0 is no limit.
	 */
	flushEntries: number;
	flushBytes: number;
	flushMs: number;
	/** Entries only stay in memory, and only the newest ones. */
	inMemory: boolean;
	/** Newest entries that are kept in memory. */
	cacheEntries: number;
	cacheBytes: number;
}

export const defaultLogOptions: LogOptions = {
	segmentSize: 2 ** 31,
	maxEntrySize: 10 << 20,
	retentionSize: 1,
	retentionMs: 86_400_000,
	minSizeToKeep: 2 ** 31,
	indexIntervalBytes: 1 << 20,
	flushEntries: 1000,
	flushBytes: 8 << 20,
	flushMs: 120_000,
	inMemory: false,
	cacheEntries: 100,
	cacheBytes: 4 << 20,
};

/** Places are one number: the segment and the position in it. */
const SEGMENT_SPAN = 2 ** 36;

/** The newest entries of a log. */
class RecentEntries {
	readonly #entries: LogEntry[] = [];
	#bytes = 0;

	add(entry: LogEntry, mostEntries: number, mostBytes: number): void {
		this.#entries.push(entry);
		this.#bytes += entry.size;
		while (this.#entries.length > mostEntries || (this.#bytes > mostBytes && this.#entries.length > 1)) {
			this.#bytes -= this.#entries.shift()!.size;
		}
	}

	clear(): void {
		this.#entries.length = 0;
		this.#bytes = 0;
	}

	get first(): number | undefined {
		return this.#entries[0]?.sn;
	}

	/** Entries from `sn` on, or from the first one that is still there, until they have at least `mostBytes`. */
	from(sn: number, mostBytes: number): LogEntry[] {
		const start = Math.max(0, sn - (this.first ?? 0));
		let end = start;
		for (let bytes = 0; end < this.#entries.length && bytes < mostBytes; end++) bytes += this.#entries[end]!.size;
		return this.#entries.slice(start, end);
	}
}

/** Reads a log entry after entry. */
export class LogReader {
	readonly log: StreamLog;
	/** Number of the entry that is read next. */
	next: number;
	/** Where the entry `sn` is. */
	#place: { readonly sn: number; readonly segment: LogSegment; readonly position: number } | undefined;

	constructor(log: StreamLog, sn: number) {
		this.log = log;
		this.next = log.resolve(sn);
	}

	/** Entries that are there, with about `mostBytes`; none if all were read. Throws if the next one was removed already. */
	read(mostBytes: number): LogEntry[] {
		const { log } = this;
		if (this.next >= log.nextSn) return [];
		if (this.next < log.startSn) {
			throw new DbError("SEQUENCE_COMPACTED_AWAY", `Sequence ${this.next} is not in the log any more, which starts at ${log.startSn}`);
		}
		const recent = log.recent(this.next, mostBytes);
		const entries = recent ?? this.#readFile(mostBytes);
		const last = entries.at(-1);
		if (last) this.next = last.sn + 1;
		return entries;
	}

	#readFile(mostBytes: number): LogEntry[] {
		const { log, next: sn } = this;
		const segment = log.segmentOf(sn);
		const isKnown = this.#place?.sn === sn && this.#place.segment === segment;
		let position = isKnown ? this.#place!.position : log.placeOf(sn, segment);
		const entries = segment.read(position, mostBytes).filter((entry) => entry.sn < log.nextSn);
		if (entries[0]?.sn !== sn) throw new DbError("CORRUPTED_DATA", `Entry ${sn} is not at its place in the log file ${segment.path}`);
		for (const { size } of entries) position += size;
		this.#place = { sn: entries.at(-1)!.sn + 1, segment, position };
		return entries;
	}

	/** Goes on at another entry. */
	seek(sn: number): void {
		this.next = this.log.resolve(sn);
	}

	/** Waits until there is an entry to read, the time is over, or the log is closed. */
	wait(milliseconds: number): Promise<void> | undefined {
		return this.next < this.log.nextSn || this.log.closed ? undefined : this.log.waitForEntry(milliseconds);
	}
}

/** The records of one shard of a stream, in files that are only added to. */
export class StreamLog {
	readonly folder: string;
	readonly options: LogOptions;
	readonly #files: Files;
	readonly #segments: LogSegment[] = [];
	readonly #places: SequenceIndex | undefined;
	readonly #times: SequenceIndex | undefined;
	readonly #recent = new RecentEntries();
	readonly #waiting = new Set<() => void>();
	/** Entries in the file that nobody may have before the disk has them. */
	readonly #unsafe: LogEntry[] = [];
	/** What was written since the disk was last asked to keep it, and when that began. */
	#unsynced = { entries: 0, bytes: 0, since: 0 };
	/** Ends when the disk has what it is busy with. */
	#syncing: Promise<void> | undefined;
	/** Why nothing can be added any more. */
	#failure: unknown;
	#nextSn = FIRST_SN;
	#startSn = FIRST_SN;
	#unindexedBytes = 0;
	#largestTime = { time: 0, sn: 0 };
	#closed = false;

	/** Opens the log in `folder`, or makes a new one. `warn` is told if its end was damaged. */
	constructor(files: Files, folder: string, options: Partial<LogOptions> = {}, warn: (message: string) => void = () => {}) {
		this.#files = files;
		this.folder = folder;
		this.options = { ...defaultLogOptions, ...options };
		if (this.options.inMemory) return;

		files.makeFolder(folder);
		const epochs = `${folder}/epoch-sn.idx`;
		if (!files.exists(epochs)) files.write(epochs, new Uint8Array(0));
		this.#places = new SequenceIndex(files, `${folder}/sn-pos.idx`);
		this.#times = new SequenceIndex(files, `${folder}/ts-sn.idx`);
		for (const name of files.list(folder)) {
			if (name.endsWith(DELETED)) files.remove(`${folder}/${name}`);
			const segment = LogSegment.ofFile(files, folder, name);
			if (segment) this.#segments.push(segment);
		}
		if (this.#segments.length === 0) this.#segments.push(new LogSegment(files, folder, 1, FIRST_SN));
		this.#startSn = this.#segments[0]!.baseSn;
		this.#recover(warn);
		const last = this.#times.last();
		if (last) this.#largestTime = { time: last.key, sn: last.value };
	}

	/** Finds the end of the log, and removes what comes after the last whole entry. */
	#recover(warn: (message: string) => void): void {
		const segment = this.#active;
		const { sn, position } = this.#lastPlace(segment);
		const { nextSn, size } = segment.end(sn, position);
		this.#nextSn = nextSn;
		if (size < segment.size) {
			warn(`Log file ${segment.path} is damaged after entry ${nextSn - 1}. Its last ${segment.size - size} bytes are removed`);
			segment.truncate(size);
		}
		this.#places!.trim(nextSn);
		this.#times!.trim(nextSn, "values");
	}

	/** The last entry of a segment whose place is known. What the index says may be wrong if the file has become shorter. */
	#lastPlace(segment: LogSegment): { sn: number; position: number } {
		for (let place = this.#places!.last(); place && place.key >= segment.baseSn; place = this.#places!.floor(place.key - 1)) {
			const position = place.value % SEGMENT_SPAN;
			if (segment.numberAt(position) === place.key) return { sn: place.key, position };
		}
		return { sn: segment.baseSn, position: 0 };
	}

	get #active(): LogSegment {
		return this.#segments.at(-1)!;
	}

	/** Number of the first entry that is still there. */
	get startSn(): number {
		return this.#startSn;
	}

	/** Number of the next entry that readers will get. */
	get nextSn(): number {
		return this.#nextSn;
	}

	/** Number of the newest entry; 0 if there never was one. */
	get committedSn(): number {
		return this.#nextSn - 1;
	}

	get closed(): boolean {
		return this.#closed;
	}

	/** Bytes of all files. */
	get size(): number {
		return this.#segments.reduce((sum, segment) => sum + segment.size, 0);
	}

	get segments(): readonly LogSegment[] {
		return this.#segments;
	}

	/**
	 * Adds a record and returns its number. It survives a crash of the process from then on, and one of the machine after {@link safe}. With
	 * `record`, which is what `data` says, readers that come soon do not have to decode it.
	 */
	append(data: Uint8Array, maxEventTime = 0, record?: LogRecord): number {
		if (this.#closed) throw new DbError("RESOURCE_NOT_INITED", "Stream was shutdown already or not initialized yet");
		if (this.#failure) throw this.#failure;
		if (data.length > this.options.maxEntrySize) {
			throw new DbError(
				"TOO_LARGE_RECORD",
				`Record of ${data.length} bytes is larger than the limit of ${this.options.maxEntrySize} bytes`,
			);
		}
		const sn = this.#nextSn + this.#unsafe.length;
		const appendTime = Date.now();
		const bytes = encodeEntry(sn, appendTime, maxEventTime, data);
		this.#unsafe.push({ sn, appendTime, maxEventTime, data, size: bytes.length, record });
		if (!this.options.inMemory) {
			try {
				this.#write(sn, bytes, maxEventTime);
			} catch (error) {
				this.#unsafe.pop();
				throw error;
			}
		}
		if (this.options.inMemory || this.options.flushEntries !== 1) this.#publish(sn);
		if (this.#unsynced.entries > 0 && !this.#syncing && this.#mustSync()) this.sync();
		return sn;
	}

	#mustSync(): boolean {
		const { flushEntries, flushBytes } = this.options;
		const { entries, bytes } = this.#unsynced;
		return (flushEntries > 0 && entries >= flushEntries) || (flushBytes > 0 && bytes >= flushBytes);
	}

	/** Lets the disk keep what was written if that has waited for long. */
	syncOld(now: number = Date.now()): void {
		const { entries, since } = this.#unsynced;
		if (entries > 0 && !this.#syncing && !this.#closed && now - since >= this.options.flushMs) this.sync();
	}

	/** Begins to make sure that all entries survive a crash of the machine. Those that come meanwhile are for the next time. */
	sync(): void {
		const last = this.#nextSn + this.#unsafe.length - 1;
		this.#unsynced = { entries: 0, bytes: 0, since: 0 };
		const syncing = this.#active.syncLater();
		if (!syncing) {
			this.#publish(last);
			return;
		}
		this.#syncing = syncing.then(
			() => {
				this.#syncing = undefined;
				this.#publish(last);
				if (this.#mustSync()) this.sync();
			},
			(error) => {
				// Nobody knows what the disk has now. The next start finds out.
				this.#syncing = undefined;
				this.#failure = error;
			},
		);
	}

	/** Lets readers have the entries up to `sn`. */
	#publish(sn: number): void {
		const { cacheEntries, cacheBytes } = this.options;
		const count = sn - this.#nextSn + 1;
		if (count <= 0) return;
		for (const entry of this.#unsafe.splice(0, count)) this.#recent.add(entry, cacheEntries, cacheBytes);
		this.#nextSn = sn + 1;
		this.#wake();
	}

	/** Waits until readers can have all that was added; undefined if they can already. */
	safe(): Promise<void> | undefined {
		return this.#unsafe.length > 0 ? this.#waitForSafe(this.#unsafe.at(-1)!.sn) : undefined;
	}

	async #waitForSafe(sn: number): Promise<void> {
		while (this.#nextSn <= sn) {
			if (this.#failure) throw this.#failure;
			await this.#syncing;
		}
	}

	#write(sn: number, bytes: Uint8Array, maxEventTime: number): void {
		if (this.#active.size > 0 && this.#active.size + bytes.length > this.options.segmentSize) this.#roll(sn);
		const segment = this.#active;
		const position = segment.size;
		segment.append(bytes);
		if (this.#unsynced.entries++ === 0) this.#unsynced.since = Date.now();
		this.#unsynced.bytes += bytes.length;
		if (maxEventTime > this.#largestTime.time) this.#largestTime = { time: maxEventTime, sn };
		this.#unindexedBytes += bytes.length;
		if (this.#unindexedBytes < this.options.indexIntervalBytes && sn !== FIRST_SN) return;
		this.#times!.add(this.#largestTime.time, this.#largestTime.sn);
		this.#places!.add(sn, segment.id * SEGMENT_SPAN + position);
		this.#unindexedBytes = 0;
	}

	#roll(sn: number): void {
		const { id } = this.#active;
		this.#times!.add(this.#largestTime.time, this.#largestTime.sn);
		this.#active.sync();
		this.#close(this.#active);
		this.#segments.push(new LogSegment(this.#files, this.folder, id + 1, sn));
	}

	/** Closes a file as soon as the disk is not busy with it any more. */
	#close(segment: LogSegment): void {
		if (this.#syncing) this.#syncing.then(() => segment.close());
		else segment.close();
	}

	/** Throws away what the log has and goes on with the entry `sn`, for a stream that has more rows than its log knows of. */
	restartAt(sn: number): void {
		const last = this.#segments.at(-1);
		for (const segment of this.#segments) segment.remove();
		this.#places?.trimHead(sn);
		this.#times?.trimHead(sn, "values");
		this.#segments.length = 0;
		if (last) this.#segments.push(new LogSegment(this.#files, this.folder, last.id + 1, sn));
		this.#recent.clear();
		this.#startSn = sn;
		this.#nextSn = sn;
	}

	/** Puts a number in the place of those that stand for the start and the end. */
	resolve(sn: number): number {
		if (sn === EARLIEST_SN) return this.#startSn;
		if (sn === LATEST_SN) return this.#nextSn;
		return Math.max(FIRST_SN, sn);
	}

	reader(sn: number): LogReader {
		return new LogReader(this, sn);
	}

	/** Entries from `sn` on if they are in memory. A log that is only in memory gives what it still has. */
	recent(sn: number, mostBytes: number): LogEntry[] | undefined {
		const { first } = this.#recent;
		if (first === undefined || (sn < first && !this.options.inMemory)) return undefined;
		return this.#recent.from(sn, mostBytes);
	}

	/** The segment that has the entry `sn`. */
	segmentOf(sn: number): LogSegment {
		return this.#segments.findLast(({ baseSn }) => baseSn <= sn)!;
	}

	/** Place of the entry `sn` in its segment. */
	placeOf(sn: number, segment: LogSegment): number {
		if (sn === segment.baseSn) return 0;
		const known = this.#places!.floor(sn);
		const isInside = known !== undefined && known.key >= segment.baseSn;
		const place = segment.find(sn, isInside ? known.value % SEGMENT_SPAN : 0);
		if (place === undefined) throw new DbError("CORRUPTED_DATA", `Entry ${sn} is not in the log file ${segment.path}`);
		return place;
	}

	/** An entry before which there are no records with an event time of `time` or later. */
	snOfTime(time: number): number {
		const found = this.#times?.floor(time)?.value ?? 0;
		return Math.max(found, this.#startSn);
	}

	waitForEntry(milliseconds: number): Promise<void> {
		return new Promise((resolve) => {
			const done = (): void => {
				clearTimeout(timer);
				this.#waiting.delete(done);
				resolve();
			};
			const timer = setTimeout(done, milliseconds);
			this.#waiting.add(done);
		});
	}

	#wake(): void {
		for (const done of [...this.#waiting]) done();
	}

	/** Removes old files whose entries up to `appliedSn` are also somewhere else. Returns how many. */
	removeOldSegments(appliedSn: number, now: number = Date.now()): number {
		const { retentionSize, retentionMs, minSizeToKeep } = this.options;
		let total = this.size;
		const isTooLarge = (size: number): boolean =>
			retentionSize > 0 && total > retentionSize && total >= minSizeToKeep && total - size > minSizeToKeep;
		const isTooOld = (segment: LogSegment): boolean => retentionMs > 0 && total > minSizeToKeep && now - segment.modified > retentionMs;
		let removed = 0;
		while (this.#segments.length > 1 && this.#segments[1]!.baseSn < appliedSn) {
			const segment = this.#segments[0]!;
			const { size } = segment;
			if (!isTooLarge(size) && !isTooOld(segment)) break;
			segment.remove();
			total -= size;
			removed++;
			this.#segments.shift();
			this.#startSn = this.#segments[0]!.baseSn;
		}
		if (removed > 0) {
			this.#places!.trimHead(this.#startSn);
			this.#times!.trimHead(this.#startSn, "values");
		}
		return removed;
	}

	/** Ends the log for readers and writers. What it has stays. */
	close(): void {
		if (this.#closed) return;
		this.#closed = true;
		if (this.#unsynced.entries > 0 || this.#unsafe.length > 0) {
			this.#active.sync();
			this.#publish(this.#nextSn + this.#unsafe.length - 1);
		}
		for (const segment of this.#segments) this.#close(segment);
		this.#places?.close();
		this.#times?.close();
		this.#wake();
	}
}
