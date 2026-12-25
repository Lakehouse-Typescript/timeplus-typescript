import { type Column, ColumnVector } from "../../columns/index.ts";
import { Block, type Header, type NameAndType } from "../../common/block.ts";
import type { ByteReader, ByteWriter } from "../../common/bytes.ts";
import { DbError } from "../../common/errors.ts";
import type { QueryContext } from "../../interpreter/context.ts";
import { interpretQuery } from "../../interpreter/query.ts";
import { startPlan } from "../../interpreter/run-query.ts";
import { backQuote, parseStatement, type SelectUnion } from "../../parser/index.ts";
import { Chunk } from "../../processors/chunk.ts";
import type { Next } from "../../processors/operator.ts";
import type { PlanRun } from "../../processors/run.ts";
import { type SequenceRange, type SourceFacts, StreamingSource } from "../../processors/streaming-source.ts";
import { types } from "../../types/index.ts";
import { resolveSubcolumn } from "../../types/subcolumns.ts";
import type { Traffic } from "../activity.ts";
import { backgroundContext } from "../background-context.ts";
import type { ColumnsDescription } from "../columns.ts";
import { concatBlocks } from "../mergetree/blocks.ts";
import type { LogEntry } from "../nativelog/entry.ts";
import type { LogReader } from "../nativelog/log.ts";
import { operations, RecordReader } from "../nativelog/record.ts";
import type { SchemaHistory } from "./schemas.ts";
import type { SeenKeys } from "./sequences.ts";
import type { StreamShard } from "./shard.ts";

/** What is known about a record besides its rows. */
interface RecordFacts {
	readonly sn: number;
	readonly appendTime: number;
	readonly schemaVersion: number;
	readonly shard: number;
}

/** Columns that a record does not have. They say something about the record itself. */
const factColumns: ReadonlyMap<string, { type: NameAndType["type"]; column(facts: RecordFacts, rows: number): Column }> = new Map([
	["_tp_sn", { type: types.int64, column: ({ sn }, rows) => int64s(sn, rows) }],
	["_tp_append_time", { type: types.int64, column: ({ appendTime }, rows) => int64s(appendTime, rows) }],
	["_tp_process_time", { type: types.int64, column: (_, rows) => int64s(Date.now(), rows) }],
	["_tp_shard", { type: types.int32, column: ({ shard }, rows) => new ColumnVector("i32", new Int32Array(rows).fill(shard)) }],
	[
		"_tp_schema_version",
		{ type: types.uint16, column: ({ schemaVersion }, rows) => new ColumnVector("u16", new Uint16Array(rows).fill(schemaVersion)) },
	],
]);

const int64s = (value: number, rows: number): Column => new ColumnVector("i64", new BigInt64Array(rows).fill(BigInt(value)));

/** How the columns that a query wants are made from those of a record. */
export class LogColumns {
	readonly header: Header;
	/** Columns of the stream that have to be read. */
	readonly stored: Header;
	readonly #make: readonly ((block: Block, facts: RecordFacts) => Column)[];

	constructor(names: readonly string[], columns: ColumnsDescription) {
		const stored: NameAndType[] = [];
		const header: NameAndType[] = [];
		const place = ({ name, type }: NameAndType): number => {
			const known = stored.findIndex((column) => column.name === name);
			return known >= 0 ? known : stored.push({ name, type }) - 1;
		};
		this.#make = names.map((name) => {
			const fact = factColumns.get(name);
			if (fact) {
				header.push({ name, type: fact.type });
				return (block, facts) => fact.column(facts, block.rows);
			}
			const own = columns.get(name);
			const found = own ? undefined : resolveSubcolumn(columns, name);
			if (!own && !found) {
				const known = columns.physical.map((column) => column.name).join(", ");
				throw new DbError("NOT_FOUND_COLUMN_IN_BLOCK", `Not found column ${name} in block. There are only columns: ${known}`);
			}
			const part = found?.part;
			header.push({ name, type: part?.type ?? own!.type });
			const position = place(found?.column ?? own!);
			return ({ columns: from }) => (part ? part.extract(from[position]!.column) : from[position]!.column);
		});
		this.header = header;
		this.stored = stored;
	}

	chunk(block: Block, facts: RecordFacts): Chunk {
		const columns = this.#make.map((make) => make(block, facts));
		return new Chunk(columns, block.rows, facts.appendTime > 0 ? { appendTime: facts.appendTime } : undefined);
	}
}

export interface StreamSourceOptions {
	/** Name of the processor in Proton. */
	readonly name: "StreamingStoreSource" | "StreamingStoreSourceChannel";
	readonly shard: StreamShard;
	readonly schemas: SchemaHistory;
	readonly columns: LogColumns;
	/** The first record, or one of the numbers that stand for the oldest and the next one. */
	readonly start: number;
	readonly context: QueryContext;
	/** Counts what is read. */
	readonly traffic: readonly Traffic[];
}

/** How many records are looked for at a time in the parts. */
const historyRange = 10_000;
/** Numbers of the kinds of sources in checkpoints. */
const processorIds = { StreamingStoreSource: 10_027, StreamingStoreSourceChannel: 10_032 } as const;

/** Reads the records of one shard as they come: a chunk for each. Ends when the stream goes away. */
export class StreamSource extends StreamingSource {
	readonly name: StreamSourceOptions["name"];
	readonly #options: StreamSourceOptions;
	readonly #reader: LogReader;
	readonly #records: RecordReader;
	readonly #timeout: number;
	readonly #mostBytes: number;
	/** The query is that of another server, which wants to know how far it is. */
	readonly #tellsSequence: boolean;
	/** The last record that chunks have told of. */
	#told: number;
	#entries: readonly LogEntry[] = [];
	#next = 0;
	/** The last record that the query knows. */
	#processed: number;
	/** The record whose rows were given last. */
	#given = -1;
	#givenTime = 0;
	#leftOut: readonly SequenceRange[] = [];
	#seen: SeenKeys | undefined;
	/** Reads what is not in the log any more. */
	#history: AsyncGenerator<Chunk, void> | undefined;

	constructor(options: StreamSourceOptions) {
		super(options.columns.header);
		const { shard, schemas, columns, start, context, name } = options;
		const { settings } = context;
		this.name = name;
		this.#options = options;
		this.#reader = shard.log.reader(start);
		this.#processed = this.#reader.next - 1;
		this.#told = this.#processed;
		this.#tellsSequence = settings.bool("remote_fetch");
		this.#records = new RecordReader(schemas.view(), columns.stored);
		this.#timeout = settings.number("record_consume_timeout_ms") || 100;
		this.#mostBytes = (settings.number("record_consume_batch_count") || 1000) * 8192;
		this.#rememberKeys();
	}

	/** Records that say that they are the same as an earlier one are left out if the query wants that. */
	#rememberKeys(): void {
		const { shard, context } = this.#options;
		const { settings } = context;
		if (!settings.bool("enable_idempotent_processing")) return;
		this.#seen = shard.seenKeys(this.#processed, settings.number("max_idempotent_ids"));
	}

	override get position(): number {
		return this.#processed;
	}

	override get firstAvailable(): number {
		return this.#reader.log.startSn;
	}

	override get facts(): SourceFacts {
		const { id, shard } = this.#options.shard;
		const { startSn, committedSn } = this.#reader.log;
		return {
			...super.facts,
			description: `stream=${id.database}.${id.name},shard=${shard}`,
			processed: { start: this.#given, end: this.#given },
			processedTime: this.#givenTime,
			available: { start: startSn, end: committedSn },
		};
	}

	override leaveOut(ranges: readonly SequenceRange[]): void {
		this.#leftOut = ranges;
	}

	/** Says that the rows of a record are given. Returns false if they must not be. */
	#give(sn: number, appendTime: number): boolean {
		this.#processed = sn;
		if (this.#leftOut.some(({ start, end }) => sn >= start && sn <= end)) return false;
		this.#given = sn;
		this.#givenTime = appendTime;
		return true;
	}

	override restartAt(sn: number): void {
		this.#reader.seek(sn);
		this.#processed = this.#reader.next - 1;
		this.#entries = [];
		this.#next = 0;
		this.#rememberKeys();
	}

	protected override read(): Next {
		if (this.#history) return this.#readHistory(this.#history);
		return this.#take() ?? this.#wait();
	}

	#chunk(block: Block, facts: RecordFacts): Chunk {
		const chunk = this.#options.columns.chunk(block, facts);
		for (const traffic of this.#options.traffic) {
			traffic.readRows += chunk.rows;
			traffic.readBytes += chunk.byteSize;
		}
		if (!this.#tellsSequence) return chunk;
		this.#told = facts.sn;
		return chunk.withContext({ sequence: facts.sn });
	}

	/** Records without rows count too. */
	#heartbeat(): Chunk {
		if (!this.#tellsSequence || this.#processed <= this.#told) return this.silence();
		this.#told = this.#processed;
		return this.silence({ sequence: this.#told });
	}

	#wait(): Next {
		const { shard } = this.#options;
		if (this.#history) return this.#readHistory(this.#history);
		if (shard.isStopped) return undefined;
		return this.#reader.wait(this.#timeout)?.then(() => (shard.isStopped ? undefined : (this.#take() ?? this.#heartbeat())));
	}

	/** Rows of the next record that has some, if there is one now. */
	#take(): Chunk | undefined {
		const { shard } = this.#options;
		while (this.#next < this.#entries.length || this.#fetch()) {
			const entry = this.#entries[this.#next++]!;
			const { sn, appendTime } = entry;
			if (!this.#give(sn, appendTime)) continue;
			const { operation, idempotentKey, schemaVersion, block } = this.#records.readEntry(entry);
			if (operation !== operations.insert || block.rows === 0) continue;
			if (idempotentKey !== "" && this.#seen && !this.#seen.add(idempotentKey, sn)) continue;
			return this.#chunk(block, { sn, appendTime, schemaVersion, shard: shard.shard });
		}
		return undefined;
	}

	/** Gets more records. Returns false if there are none, or if the next ones have to be looked for in the parts. */
	#fetch(): boolean {
		const reader = this.#reader;
		const { log } = reader;
		if (this.#history || log.closed) return false;
		if (reader.next < log.startSn) {
			const { shard, context } = this.#options;
			const { settings } = context;
			if (shard.storage && settings.bool("enable_backfill_from_historical_store")) {
				this.#history = this.#readParts(log.startSn);
				return false;
			}
			if (settings.bool("throw_if_sequence_has_hole")) reader.read(0);
			this.restartAt(log.startSn);
		}
		this.#entries = reader.read(this.#mostBytes);
		this.#next = 0;
		return this.#entries.length > 0;
	}

	async #readHistory(history: AsyncGenerator<Chunk, void>): Promise<Chunk> {
		const { value } = await history.next();
		return value ?? this.#heartbeat();
	}

	/** Rows of the records before `end`, which are not in the log any more, from the parts. */
	async *#readParts(end: number): AsyncGenerator<Chunk, void> {
		const { columns, shard, schemas } = this.#options;
		const first = this.#processed;
		let isFound = false;
		for (let after = first; after + 1 < end; ) {
			const last = Math.min(after + historyRange, end - 1);
			const run = await this.#queryParts(after, last);
			try {
				for await (const { sn, block } of bySequence(run, columns.stored)) {
					isFound = true;
					if (this.#give(sn, 0)) yield this.#chunk(block, { sn, appendTime: 0, schemaVersion: schemas.version, shard: shard.shard });
				}
			} finally {
				run.close();
			}
			after = last;
			this.#processed = last;
		}
		if (!isFound && this.#options.context.settings.bool("throw_if_sequence_has_hole") && !(await this.#hasParts(end))) {
			const { committedSn } = this.#reader.log;
			throw new DbError(
				"SEQUENCE_COMPACTED_AWAY",
				`Failed to catch up any compacted sns from historical store, fetched_sn=${first + 1}, log_start_sn=${end}, log_committed_sn=${committedSn}`,
			);
		}
		this.#history = undefined;
		this.restartAt(end);
	}

	/** Whether the parts have any rows from the record `start` on. If so, the ones before it went away because of a TTL or the like. */
	async #hasParts(start: number): Promise<boolean> {
		const run = await this.#queryParts(start - 1, this.#reader.log.committedSn);
		try {
			for await (const { rows } of run) if (rows > 0) return true;
			return false;
		} finally {
			run.close();
		}
	}

	async #queryParts(after: number, last: number): Promise<PlanRun> {
		const { shard, context, columns } = this.#options;
		const { database, name } = shard.id;
		const names = [...columns.stored.map((column) => backQuote(column.name)), "_tp_sn"].join(", ");
		const query = parseStatement(
			`SELECT ${names} FROM table(${backQuote(database)}.${backQuote(name)}) WHERE _tp_sn > ${after} AND _tp_sn <= ${last} ORDER BY _tp_sn ASC`,
		);
		// Rows that are missing here would be missing in a view.
		const own = backgroundContext(context.engine);
		own.settings.set("shards", String(shard.shard));
		own.begin();
		try {
			const interpreter = await interpretQuery(query as SelectUnion, own);
			const run = await startPlan(await interpreter.plan(), own);
			run.onEnd = () => own.finish();
			return run;
		} catch (error) {
			own.finish(error);
			throw error;
		}
	}

	override close(): void {
		void this.#history?.return();
		super.close();
	}

	protected override save(output: ByteWriter): void {
		const { shard } = this.#options;
		output.u32(processorIds[this.name]);
		output.string(shard.uuid);
		output.i32(shard.shard);
		output.u64(BigInt(this.#processed));
	}

	protected override load(input: ByteReader): void {
		const { uuid, shard } = this.#options.shard;
		const [processor, savedUuid, savedShard] = [input.u32(), input.string(), input.i32()];
		const fail = (message: string): never => {
			throw new DbError("RECOVER_CHECKPOINT_FAILED", message);
		};
		const id = processorIds[this.name];
		if (processor !== id) fail(`Found mismatched processor ID. Recovered=${processor}, new=${id}`);
		if (savedUuid !== uuid || savedShard !== shard) {
			fail(`Found mismatched stream shard. recovered=${savedUuid}-${savedShard}, current=${uuid}-${shard}`);
		}
		this.restartAt(Number(input.i64()) + 1);
	}
}

/** Puts rows together that belong to the same record. They are sorted by its number, which is the last column. */
async function* bySequence(chunks: AsyncIterable<Chunk>, header: Header): AsyncGenerator<{ sn: number; block: Block }, void> {
	let sn = 0;
	let held: Block[] = [];
	for await (const { columns, rows } of chunks) {
		if (rows === 0) continue;
		const numbers = (columns.at(-1)!.full() as ColumnVector).data;
		const all = new Block(
			header.map((column, i) => ({ ...column, column: columns[i]!.full() })),
			rows,
		);
		for (let start = 0, end = 0; start < rows; start = end) {
			while (end < rows && numbers[end] === numbers[start]) end++;
			const next = Number(numbers[start]);
			if (held.length > 0 && next !== sn) {
				yield { sn, block: concatBlocks(held) };
				held = [];
			}
			sn = next;
			held.push(all.slice(start, end));
		}
	}
	if (held.length > 0) yield { sn, block: concatBlocks(held) };
}
