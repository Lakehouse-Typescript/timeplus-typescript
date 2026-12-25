import { ColumnVector } from "../../columns/index.ts";
import { Block, type Header } from "../../common/block.ts";
import { bytesToString, stringToBytes } from "../../common/bstr.ts";
import { DbError } from "../../common/errors.ts";
import type { QueryContext } from "../../interpreter/context.ts";
import { DefaultsFiller } from "../defaults.ts";
import { concatBlocks } from "../mergetree/blocks.ts";
import { writeParts } from "../mergetree/insert-sink.ts";
import { formatSequenceInfo, type IdempotentKey, isValidRange, parseSequenceInfo, type SequenceInfo } from "../mergetree/sequence-info.ts";
import type { StorageSettings } from "../mergetree/settings.ts";
import { MergeTreeTable } from "../mergetree/table.ts";
import type { LogEntry } from "../nativelog/entry.ts";
import type { LogOptions, LogReader, StreamLog } from "../nativelog/log.ts";
import type { LogStore } from "../nativelog/log-store.ts";
import { type LogRecord, operations, RecordReader } from "../nativelog/record.ts";
import type { TableId } from "../table.ts";
import { runCommand } from "./commands.ts";
import type { StreamDefinition } from "./definition.ts";
import type { SchemaHistory } from "./schemas.ts";
import { CommittedSequence, type MissingRange, missingRanges, newestKeys, SeenKeys } from "./sequences.ts";

/** Bytes of the log that are read at a time. */
const readSize = 1 << 20;
/** `committed_sn.txt` may be behind by this many records, and by this many milliseconds. */
const mostUnsaved = 100;
const saveInterval = 10_000;
/** What to do when rows cannot be written into parts: how long to wait, and how often to try again before others have their turn. */
const retryInterval = 2_000;
const mostRetries = 10;
/** The longest time until rows that are left are tried again. */
const longestInterval = 60_000;
const tooManyPartsInterval = 1_000;

/** Where the rows of a stream are, besides the memory. */
export type StorageKind = "hybrid" | "streaming" | "memory";

export interface ShardOptions {
	readonly id: TableId;
	readonly shard: number;
	/** Folder of the stream. */
	readonly path: string;
	/** Names the log. */
	readonly uuid: string;
	readonly definition: StreamDefinition;
	readonly kind: StorageKind;
	readonly schemas: SchemaHistory;
	readonly logs: LogStore;
	readonly context: QueryContext;
	readonly attach: boolean;
	readonly restore?: boolean | undefined;
}

/** What the settings of a stream say about its log. 0 stands for what the server does, and a negative number for no limit. */
export function logOptions(settings: StorageSettings, defaults: LogOptions, kind: StorageKind): LogOptions {
	const limit = (name: string, normal: number): number => {
		const value = settings.number(name);
		return value === 0 ? normal : Math.max(0, value);
	};
	return {
		...defaults,
		retentionSize: limit("logstore_retention_bytes", defaults.retentionSize),
		retentionMs: limit("logstore_retention_ms", defaults.retentionMs),
		flushEntries: Math.max(0, settings.number("logstore_flush_messages")),
		flushMs: Math.max(0, settings.number("logstore_flush_ms")),
		inMemory: kind === "memory",
	};
}

/** Records with the same columns that go into parts together. */
interface Batch {
	readonly start: number;
	readonly version: number;
	readonly blocks: { readonly sn: number; readonly block: Block }[];
	readonly keys: IdempotentKey[];
}

/**
 * One shard of a stream: a log, which takes new rows, and parts, which they are moved to a little later.
 * A shard only ever does one thing with its parts at a time.
 */
export class StreamShard {
	readonly shard: number;
	/** The parts. Streams that are only in memory have none. */
	readonly storage: MergeTreeTable | undefined;
	readonly #options: ShardOptions;
	readonly #committedFile: CommittedSequence | undefined;
	readonly #context: QueryContext;
	#log: StreamLog | undefined;
	#reader: LogReader | undefined;
	#records: { readonly version: number; readonly reader: RecordReader } | undefined;
	readonly #fillers = new Map<string, DefaultsFiller>();
	#seen: SeenKeys;
	/** The rows of all records up to this one are in parts, except for those that are {@link StreamShard.#left}. */
	#committed = 0;
	/** Records whose rows could not be written, in the order of the log. They stay there and are tried again, also after a restart. */
	#left: readonly MissingRange[] = [];
	#leftInterval = retryInterval;
	#cancelRetry: (() => void) | undefined;
	#pendingRows = 0;
	#pendingBytes = 0;
	#lastCommit = Date.now();
	#timer: { readonly due: number; readonly cancel: () => void } | undefined;
	#cancelSave: (() => void) | undefined;
	#turn: Promise<unknown> = Promise.resolve();
	/** The shard starts or is about to stop, so that nothing is tried for long. */
	#isStarting = true;
	#isEnding = false;
	#isStopped = false;
	readonly #stopWaiting = new Set<() => void>();
	#id: TableId;

	constructor(options: ShardOptions) {
		this.#options = options;
		this.#id = options.id;
		const { shard, definition, kind, context, path, attach, restore, id } = options;
		this.shard = shard;
		const { files } = context.engine;
		const folder = `${path}/${shard}`;
		if (kind !== "memory") {
			this.#committedFile = new CommittedSequence(files, folder);
			const metadata = { ...definition.metadata, version: 0 };
			const keyed = definition.semantic === "changelog_kv" || definition.semantic === "versioned_kv";
			this.storage = new MergeTreeTable(
				id,
				{ ...definition, metadata },
				{ engine: "MergeTree", path: folder, context, attach, restore, shard, keyed, committedSequence: () => this.#committedFile!.saved },
			);
		}
		this.#context = this.storage?.store.backgroundContext() ?? context;
		// Rows were taken already, so that it is too late to complain about the number of partitions.
		if (this.storage) {
			this.#context.settings.set("max_partitions_per_insert_block", "0");
			this.#context.settings.set("mutations_sync", "2");
		}
		this.#seen = new SeenKeys(this.#mostKeys);
	}

	get #mostKeys(): number {
		return this.#options.context.settings.number("max_idempotent_ids");
	}

	/** Its rows are moved from the log to the parts. */
	get #commits(): boolean {
		return this.#options.kind === "hybrid";
	}

	get isStopped(): boolean {
		return this.#isStopped || !this.#log;
	}

	get log(): StreamLog {
		if (!this.#log || this.#isStopped) {
			const { database, name } = this.id;
			throw new DbError("RESOURCE_NOT_INITED", `Stream '${database}.${name}' is still initializing or was already shutdown`);
		}
		return this.#log;
	}

	get id(): TableId {
		return this.#id;
	}

	rename(id: TableId): void {
		this.#id = id;
		this.storage?.rename(id);
	}

	/** Names the log, and the stream in checkpoints. */
	get uuid(): string {
		return this.#options.uuid;
	}

	/** The last record whose rows are in the parts. */
	get committedSn(): number {
		return this.#committed;
	}

	/** Some rows of earlier records could not be written into parts yet. */
	get hasRowsLeft(): boolean {
		return this.#left.length > 0;
	}

	get #name(): string {
		const { database, name } = this.id;
		return `${database}.${name}.${this.shard}`;
	}

	#logMessage(level: "error" | "warning" | "information", message: string): void {
		this.#options.context.engine.log(level, this.#name, message);
	}

	/** Opens the log and brings the parts up to date. */
	async startup(): Promise<void> {
		const { id, uuid, shard, logs, definition, kind } = this.#options;
		const applied = (): number => (this.#commits ? this.#committedFile!.saved : (this.#log?.committedSn ?? 0));
		this.#log = logs.open(id.database, uuid, shard, logOptions(definition.settings, logs.defaults, kind), applied);
		this.storage?.startup();
		if (!this.#commits) return;
		await this.#exclusive(() => this.#recover());
		await this.flush();
		this.#isStarting = false;
	}

	/** Finds out what is not in the parts after a restart, and moves it there. */
	async #recover(): Promise<void> {
		const log = this.#log!;
		const infos = this.#sequencesOfParts();
		this.#seen = new SeenKeys(
			this.#mostKeys,
			newestKeys(
				infos.flatMap(({ keys }) => keys ?? []),
				this.#mostKeys,
			),
		);
		const saved = Math.max(this.#committedFile!.saved, this.#firstSn(log) - 1, 0);
		const { ranges, committed, last } = missingRanges(
			infos.flatMap((info) => info.ranges),
			saved,
		);
		this.#committed = committed;
		for (const range of ranges) this.#leave(await this.#recoverRange(range));
		if (ranges.length > 0 && !this.hasRowsLeft) {
			this.#logMessage("information", `Recovered ${ranges.length} missing ranges of records up to ${last}`);
		}
		this.#committed = last;
		if (last >= log.nextSn) {
			this.#logMessage("warning", `The log ends at record ${log.committedSn}, but there are parts with rows up to ${last}`);
			log.restartAt(last + 1);
		}
		this.#reader = log.reader(last + 1);
		this.#save();
	}

	/** Which records are in the parts. What makes no sense is left out, so that these records are read again. */
	#sequencesOfParts(): SequenceInfo[] {
		return this.storage!.store.parts.active.flatMap(({ content, name }) => {
			if (!content.sequences) return [];
			const { ranges, keys } = parseSequenceInfo(bytesToString(content.sequences));
			const valid = ranges.filter(isValidRange);
			for (const { start, end, index, parts } of ranges.filter((range) => !isValidRange(range))) {
				this.#logMessage("error", `Part ${name} has a broken range of records (${start}, ${end}, ${index}, ${parts})`);
			}
			return [{ ranges: valid, keys }];
		});
	}

	/** The record that a shard without parts begins with. */
	#firstSn(log: StreamLog): number {
		const isLatest = this.#options.definition.settings.string("logstore_auto_offset_reset") === "latest";
		if (log.startSn === 1 || this.storage!.store.parts.active.length > 0) return 1;
		return isLatest ? log.nextSn : log.startSn;
	}

	/** Reads records again whose parts, or some of them, are missing. Gives those that cannot be written. */
	async #recoverRange(range: MissingRange): Promise<MissingRange[]> {
		const log = this.#log!;
		const start = Math.max(range.start, log.startSn);
		const end = Math.min(range.end, log.committedSn);
		if (start !== range.start || end !== range.end) {
			this.#logMessage("warning", `Records from ${range.start} to ${range.end} are missing in the parts, and not all are in the log`);
		}
		if (start > end) return [];
		const reader = log.reader(start);
		const left: MissingRange[] = [];
		let entries: LogEntry[] = [];
		while (reader.next <= end) {
			entries.push(...reader.read(readSize).filter(({ sn }) => sn <= end));
			// Records of parts that are there have to stay together.
			if (range.parts) continue;
			left.push(...(await this.#commit(entries, { ...range, skipsCommands: true })));
			entries = [];
		}
		if (entries.length > 0) left.push(...(await this.#commit(entries, { ...range, skipsCommands: true })));
		return left;
	}

	/** Remembers records whose rows could not be written, and tries them again later. */
	#leave(ranges: readonly MissingRange[]): void {
		for (const { start, end } of ranges) {
			this.#logMessage("warning", `Records from ${start} to ${end} stay in the log until their rows can be written into parts`);
		}
		if (ranges.length > 0) this.#left = [...this.#left, ...ranges].sort((a, b) => a.start - b.start);
		if (this.#left.length === 0 || this.#cancelRetry || this.#isEnding) return;
		const { background } = this.#options.context.engine;
		const again = (): Promise<void> => {
			this.#cancelRetry = undefined;
			return this.#exclusive(() => this.#writeLeft());
		};
		this.#cancelRetry = background.schedule(again, this.#leftInterval, this.#name);
		this.#leftInterval = Math.min(this.#leftInterval * 2, longestInterval);
	}

	/** Tries to write the rows that are left. */
	async #writeLeft(): Promise<void> {
		for (const range of this.#left) {
			if (this.#isEnding) return;
			const still = await this.#recoverRange(range);
			this.#left = this.#left.flatMap((one) => (one === range ? still : [one]));
		}
		if (this.#left.length > 0) return this.#leave([]);
		this.#leftInterval = retryInterval;
		this.#save();
	}

	/** Does something with the parts while nothing else does. */
	#exclusive<T>(work: () => Promise<T>): Promise<T> {
		const result = this.#turn.then(work);
		this.#turn = result.catch(() => {});
		return result;
	}

	/** Changes the definition of the parts. `work` runs while no rows are on their way into them. */
	change(work: () => Promise<void>): Promise<void> {
		return this.#exclusive(async () => {
			await work();
			this.#fillers.clear();
		});
	}

	/** Takes over what the settings of the stream say about the log. */
	configure(settings: StorageSettings): void {
		Object.assign(this.log.options, logOptions(settings, this.#options.logs.defaults, this.#options.kind));
	}

	/** Waits until all records that were added can be read; undefined if they can already. */
	safe(): Promise<void> | undefined {
		return this.#log?.safe();
	}

	/** Adds a record to the log and returns its number. Others get it after {@link safe}. `record` is what `data` says, if it may be kept. */
	append(data: Uint8Array, rows: number, record?: LogRecord): number {
		const sn = this.log.append(data, 0, record);
		if (!this.#commits) return sn;
		this.#pendingRows += rows;
		this.#pendingBytes += data.length;
		this.#planCommit();
		return sn;
	}

	/** Moves rows to the parts at once if there are many, or if that was not done for some time. */
	#planCommit(): void {
		if (this.#isStopped) return;
		const { settings } = this.storage!.store.schema;
		const isMuch =
			this.#pendingRows >= settings.number("flush_threshold_count") || this.#pendingBytes >= settings.number("flush_threshold_bytes");
		const due = isMuch ? 0 : this.#lastCommit + settings.number("flush_threshold_ms");
		if (this.#timer && this.#timer.due <= due) return;
		this.#timer?.cancel();
		const { background } = this.#options.context.engine;
		this.#timer = {
			due,
			cancel: background.schedule(() => this.flush(), Math.max(0, due - Date.now()), this.#name),
		};
	}

	/** True if there are rows in the log that are not in the parts yet. */
	get isBehind(): boolean {
		return this.#reader !== undefined && this.#committed < this.#log!.committedSn;
	}

	/** Waits for rows that are on their way into the parts because there are many, unless there are too many parts for that. */
	async settle(): Promise<void> {
		if (this.#timer?.due !== 0) return;
		try {
			await this.storage!.store.checkPartCount(this.#context);
		} catch {
			return;
		}
		await this.flush();
	}

	/** Moves all rows that are in the log now to the parts. */
	flush(): Promise<void> {
		return this.#exclusive(async () => {
			await this.safe()?.catch((error) => this.#logMessage("error", `Cannot write the log: ${error}`));
			this.#timer?.cancel();
			this.#timer = undefined;
			const reader = this.#reader;
			if (!reader) return;
			this.#pendingRows = 0;
			this.#pendingBytes = 0;
			const end = this.#log!.committedSn;
			// What is not written before a stop is read again after the next start.
			while (reader.next <= end && !this.#isStopped && !(this.#isEnding && this.hasRowsLeft)) await this.#commitSome(reader, end);
		});
	}

	async #commitSome(reader: LogReader, end: number): Promise<void> {
		const { settings } = this.storage!.store.schema;
		const mostBytes = Math.max(1, settings.number("flush_threshold_bytes"));
		const entries: LogEntry[] = [];
		let bytes = 0;
		while (reader.next <= end && bytes < mostBytes) {
			for (const entry of reader.read(Math.min(readSize, mostBytes - bytes))) {
				entries.push(entry);
				bytes += entry.size;
			}
		}
		await this.#commit(entries);
		this.#lastCommit = Date.now();
		await new Promise((resolve) => setTimeout(resolve, 0));
	}

	#read(entry: LogEntry): LogRecord {
		const { schemas } = this.#options;
		if (this.#records?.version !== schemas.version) {
			this.#records = { version: schemas.version, reader: new RecordReader(schemas.view()) };
		}
		return this.#records.reader.readEntry(entry);
	}

	/** Moves records to the parts. With a `range` they are those of parts that are gone, and those that cannot be written are given back. */
	async #commit(entries: readonly LogEntry[], range?: MissingRange & { readonly skipsCommands: boolean }): Promise<MissingRange[]> {
		const left: MissingRange[] = [];
		let batch: Batch | undefined;
		const finish = async (end: number): Promise<void> => {
			const failed = batch && (await this.#write(batch, end, range));
			batch = undefined;
			if (range) {
				if (failed) left.push(failed);
				return;
			}
			if (failed) this.#leave([failed]);
			this.#committed = end;
		};
		let last = 0;
		for (const entry of entries) {
			const { sn } = entry;
			let record: LogRecord;
			try {
				record = this.#read(entry);
			} catch (error) {
				this.#logMessage("error", `Cannot read record ${sn}, which is left out: ${error}`);
				continue;
			}
			const { idempotentKey, operation, schemaVersion, block } = record;
			if (idempotentKey !== "" && !this.#seen.add(idempotentKey, sn)) continue;
			if (operation !== operations.insert) {
				await finish(last || sn - 1);
				// Parts that come after a command show that it was carried out.
				if (!range?.skipsCommands) await this.#runCommand(record, sn);
				last = sn;
				continue;
			}
			if (batch && batch.version !== schemaVersion) await finish(last);
			batch ??= { start: sn, version: schemaVersion, blocks: [], keys: [] };
			batch.blocks.push({ sn, block });
			if (idempotentKey !== "") batch.keys.push({ time: sn, name: idempotentKey });
			last = sn;
		}
		const end = entries.at(-1)?.sn;
		if (end === undefined) return left;
		await finish(end);
		if (!range) this.#saveLater();
		return left;
	}

	async #runCommand(record: LogRecord, sn: number): Promise<void> {
		// It is about the rows that came before.
		if (this.hasRowsLeft) await this.#writeLeft();
		try {
			await runCommand(this.storage!, record, this.#context);
			if (record.operation === operations.truncate) this.#left = [];
		} catch (error) {
			this.#logMessage("error", `Failed to carry out the statement of record ${sn}: ${error}`);
		}
		this.#committed = sn;
		// If it were done once more after a restart, it would change rows that came later.
		this.#save();
	}

	/** Writes the rows of some records as new parts. If that does not work, it says what is missing. */
	async #write({ start, version, blocks, keys }: Batch, end: number, range?: MissingRange): Promise<MissingRange | undefined> {
		const { store, maintenance } = this.storage!;
		const [first, last] = range?.parts ? [range.start, range.end] : [start, end];
		const done = new Set<number>();
		let count = 0;
		for (let tries = 0; ; tries++) {
			await this.#waitForMerges();
			const started = performance.now();
			try {
				const block = this.#complete(blocks, version);
				const sequences = (index: number, parts: number): Uint8Array =>
					stringToBytes(formatSequenceInfo({ ranges: [{ start: first, end: last, index, parts }], keys }));
				const written = writeParts(store, block, this.#context, sequences);
				await store.settled(written);
				count = written.length;
				for (const part of written) {
					const { index, parts } = parseSequenceInfo(bytesToString(part.content.sequences!)).ranges[0]!;
					const isThere = range?.parts?.count === parts && !range.parts.missing.includes(index);
					if (isThere || done.has(index)) {
						store.discard(part);
						continue;
					}
					store.assignBlock(part);
					store.commit(part);
					done.add(index);
					store.recordNew([part], started);
				}
				maintenance.trigger();
				return undefined;
			} catch (error) {
				const message = `Failed to write records from ${first} to ${last} into parts: ${error}`;
				this.#logMessage("error", message);
			}
			// Rows that are tried again anyway do not hold up what comes after them.
			if (range || this.#isStarting || this.#isEnding || this.hasRowsLeft || tries >= mostRetries) break;
			await this.#pause(retryInterval);
		}
		const isPartial = range?.parts || done.size > 0;
		if (!isPartial) return { start: first, end: last };
		const wanted = range?.parts?.missing ?? Array.from({ length: count }, (_, index) => index);
		return { start: first, end: last, parts: { count: range?.parts?.count ?? count, missing: wanted.filter((index) => !done.has(index)) } };
	}

	/** Waits while there are too many parts. */
	async #waitForMerges(): Promise<void> {
		while (!this.#isEnding) {
			try {
				return await this.storage!.store.checkPartCount(this.#context);
			} catch (error) {
				this.#logMessage("warning", String(error));
			}
			await this.#pause(tooManyPartsInterval);
		}
	}

	#pause(milliseconds: number): Promise<void> {
		return new Promise((resolve) => {
			const done = (): void => {
				clearTimeout(timer);
				this.#stopWaiting.delete(done);
				resolve();
			};
			const timer = setTimeout(done, milliseconds);
			this.#stopWaiting.add(done);
		});
	}

	/** Puts the rows of records with the same columns together, and adds what the parts have besides. */
	#complete(blocks: Batch["blocks"], version: number): Block {
		const all = blocks.length === 1 ? blocks[0]!.block : concatBlocks(blocks.map(({ block }) => block));
		const filled = this.#fill(all, version);
		const { rows } = filled;
		const columns = filled.columns.map((column) => {
			if (column.name === "_tp_sn") {
				const numbers = new BigInt64Array(rows);
				let row = 0;
				for (const { sn, block } of blocks) numbers.fill(BigInt(sn), row, (row += block.rows));
				return { ...column, column: new ColumnVector("i64", numbers) };
			}
			if (column.name === "_tp_index_time") {
				const now = new BigInt64Array(rows).fill(BigInt(Date.now()));
				return { ...column, column: new ColumnVector("i64", now) };
			}
			return { ...column, column: column.column.full() };
		});
		return new Block(columns, rows);
	}

	/** Gives rows that were written with another definition the columns that they do not have. */
	#fill(block: Block, version: number): Block {
		const wanted = this.storage!.store.physicalHeader;
		const { header } = block;
		if (sameColumns(header, wanted)) return block;
		const key = `${version} ${header.map(({ name }) => name).join(" ")}`;
		let filler = this.#fillers.get(key);
		if (!filler) {
			filler = new DefaultsFiller(header, wanted, this.storage!.metadata.columns, this.#context, { fillers: true });
			this.#fillers.set(key, filler);
		}
		return filler.fill(block);
	}

	/** The parts have all rows of the records up to this one. */
	get #allWritten(): number {
		return Math.min(this.#committed, (this.#left[0]?.start ?? Number.POSITIVE_INFINITY) - 1);
	}

	#save(): void {
		this.#cancelSave?.();
		this.#cancelSave = undefined;
		if (this.#allWritten > 0) this.#committedFile!.save(this.#allWritten);
	}

	#saveLater(): void {
		if (this.#allWritten - this.#committedFile!.saved >= mostUnsaved) {
			this.#save();
			return;
		}
		const { background } = this.#options.context.engine;
		this.#cancelSave ??= background.schedule(() => this.#exclusive(async () => this.#save()), saveInterval, this.#name);
	}

	/** Names of blocks that were inserted up to a record. */
	seenKeys(sn: number, most: number): SeenKeys {
		return this.#seen.upTo(sn, most);
	}

	/** Ends all work. Unless the stream goes away, the rest of the log is moved to the parts before. */
	async shutdown(isDropped = false): Promise<void> {
		this.#isEnding = true;
		for (const done of [...this.#stopWaiting]) done();
		if (!this.isStopped && this.#commits && !isDropped) await this.flush();
		this.#isStopped = true;
		this.#timer?.cancel();
		this.#cancelRetry?.();
		await this.#turn;
		if (this.#commits && this.#log && !isDropped) this.#save();
		this.#cancelSave?.();
		this.#options.logs.close(this.#options.uuid, this.shard);
		await this.storage?.shutdown();
	}

	/** Removes everything. Comes after {@link shutdown}. */
	drop(): void {
		this.#options.logs.remove(this.#options.uuid, this.shard);
		this.storage?.drop();
	}
}

const sameColumns = (a: Header, b: Header): boolean => a.length === b.length && a.every(({ name }, i) => name === b[i]!.name);
