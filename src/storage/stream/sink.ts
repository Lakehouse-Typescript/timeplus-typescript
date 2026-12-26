import { type Column, ColumnNullable, ColumnString, ColumnVector } from "../../columns/index.ts";
import { Block, type Header } from "../../common/block.ts";
import type { CompressionCodec } from "../../common/compression/codec.ts";
import { DbError, toDbError } from "../../common/errors.ts";
import type { QueryContext } from "../../interpreter/context.ts";
import type { Chunk } from "../../processors/chunk.ts";
import type { Traffic } from "../activity.ts";
import { encodeRecord, type LogRecord, operations } from "../nativelog/record.ts";
import type { Sink } from "../table.ts";
import type { StreamShard } from "./shard.ts";
import type { RecordLimits, Sharding } from "./sharding.ts";

export interface StreamSinkOptions {
	readonly context: QueryContext;
	/** Counts what is written. */
	readonly traffic: readonly Traffic[];
	readonly shards: readonly StreamShard[];
	readonly sharding: Sharding;
	/** Columns of the definition, and its version. */
	readonly schema: Header;
	readonly version: number;
	/** Columns that the rows come with. */
	readonly header: Header;
	readonly codec: CompressionCodec | undefined;
	readonly mostEntryBytes: number;
}

/** How large the records of an `INSERT` may be. */
function limitsOf({ settings }: QueryContext, mostEntryBytes: number): RecordLimits {
	const bytes = settings.isChanged("max_insert_block_bytes") ? settings.number("max_insert_block_bytes") : mostEntryBytes;
	return { rows: Math.max(1, settings.number("max_insert_block_size")), bytes: bytes || mostEntryBytes };
}

/** Bytes that cannot be freed as long as the column is there; undefined if it can look different after it was written and read. */
function heldBytes(column: Column): number | undefined {
	if (column instanceof ColumnVector) return column.data.buffer.byteLength;
	if (column instanceof ColumnString) return column.offsets.buffer.byteLength + column.chars.buffer.byteLength;
	if (!(column instanceof ColumnNullable)) return undefined;
	const nested = heldBytes(column.nested);
	return nested === undefined ? undefined : nested + column.nulls.buffer.byteLength;
}

/** Whether readers may get the block as it is, which the log keeps for a while then. It must not hold much more memory than its record. */
function mayBeKept({ columns }: Block, recordBytes: number): boolean {
	let bytes = 0;
	for (const { column } of columns) {
		bytes += heldBytes(column) ?? Number.POSITIVE_INFINITY;
		if (bytes > 3 * recordBytes) return false;
	}
	return true;
}

/** Turns an error of the log into the one of an `INSERT`. */
function failed(error: unknown): never {
	const { codeName } = toDbError(error);
	throw new DbError(codeName, `Failed to ingest data, error_message='${codeName}'`);
}

/** Adds the rows of an `INSERT` to the logs of the shards. They are safe when {@link write} is done. */
export class StreamSink implements Sink {
	readonly header: Header;
	readonly #options: StreamSinkOptions;
	readonly #limits: RecordLimits;
	/** Places of the columns in the definition; absent if all are there. */
	readonly #positions: readonly number[] | undefined;
	readonly #key: string;
	#chunks = 0;

	constructor(options: StreamSinkOptions) {
		this.#options = options;
		const { header, schema, context, mostEntryBytes } = options;
		this.header = header;
		this.#limits = limitsOf(context, mostEntryBytes);
		this.#key = context.settings.string("idempotent_id");
		if (header.length !== schema.length) this.#positions = header.map(({ name }) => schema.findIndex((column) => column.name === name));
	}

	write({ columns, rows, byteSize }: Chunk): void | Promise<void> {
		if (rows === 0) return undefined;
		const { sharding, shards, version, codec } = this.#options;
		const block = new Block(
			this.header.map(({ name, type }, i) => ({ name, type, column: columns[i]!.full() })),
			rows,
		);
		const chunk = this.#chunks++;
		const key = this.#options.context.viewBlockId ?? (this.#key && `${this.#key}-${chunk}`);
		// Counts the records of each shard.
		const counts = new Map<number, number>();
		for (const piece of sharding.split(block, this.#limits)) {
			const count = counts.get(piece.shard) ?? 0;
			counts.set(piece.shard, count + 1);
			const record: LogRecord = {
				operation: operations.insert,
				idempotentKey: key && `${key}-${count}`,
				schemaVersion: version,
				block: piece.block,
				positions: this.#positions,
			};
			const data = encodeRecord({ ...record, codec });
			try {
				shards[piece.shard]!.append(data, piece.block.rows, mayBeKept(piece.block, data.length) ? record : undefined);
			} catch (error) {
				failed(error);
			}
		}
		for (const traffic of this.#options.traffic) {
			traffic.writtenRows += rows;
			traffic.writtenBytes += byteSize;
		}
		const waiting = [...counts.keys()].flatMap((shard) => shards[shard]!.safe() ?? []);
		return waiting.length > 0 ? Promise.all(waiting).then(() => {}, failed) : undefined;
	}

	flush(): void {}

	async finish(): Promise<void> {
		await Promise.all(this.#options.shards.map((shard) => shard.settle()));
	}

	abort(): void {}
}
