import { ColumnVector } from "../../columns/index.ts";
import { Block, type Header } from "../../common/block.ts";
import { stringToBytes } from "../../common/bstr.ts";
import type { QueryContext } from "../../interpreter/context.ts";
import type { ColumnsDescription } from "../columns.ts";
import { DefaultsFiller } from "../defaults.ts";
import { concatBlocks } from "../mergetree/blocks.ts";
import type { PartStore } from "../mergetree/part-store.ts";
import { formatSequenceInfo, type IdempotentKey } from "../mergetree/sequence-info.ts";

/** Rows of some records of the log on their way into parts. The records were written with the same definition of the stream. */
export interface RecordBatch {
	readonly version: number;
	/** The first and the last record that the parts stand for. Records in between may have no rows. */
	readonly start: number;
	readonly end: number;
	/** Names of blocks among them, so that the same block is not taken twice. */
	readonly keys: readonly IdempotentKey[];
	/** When the rows became part of the stream, in milliseconds since 1970. */
	readonly indexTime: number;
}

/** A batch whose records nobody has read yet. */
export interface UnreadBatch extends RecordBatch {
	readonly records: readonly { readonly sn: number; readonly data: Uint8Array }[];
	/** Columns of the stream at that time. */
	readonly header: Header;
}

/** Asks for new parts with the rows of some records. */
export interface WriteRequest {
	readonly store: PartStore;
	readonly context: QueryContext;
	readonly batch: UnreadBatch;
}

/** Content of `sn.txt` for one of the parts that a batch becomes. */
export const sequencesOf =
	({ start, end, keys }: RecordBatch) =>
	(index: number, parts: number): Uint8Array =>
		stringToBytes(formatSequenceInfo({ ranges: [{ start, end, index, parts }], keys }));

/** Makes one block out of records, with all columns that parts have. */
export class RecordJoiner {
	readonly #columns: ColumnsDescription;
	readonly #wanted: Header;
	readonly #context: QueryContext;
	/** For the columns of older definitions. */
	readonly #fillers = new Map<string, DefaultsFiller>();

	constructor(columns: ColumnsDescription, context: QueryContext) {
		this.#columns = columns;
		this.#wanted = columns.physical.map(({ name, type }) => ({ name, type }));
		this.#context = context;
	}

	join(records: readonly { readonly sn: number; readonly block: Block }[], { version, indexTime }: RecordBatch): Block {
		const { rows, columns } = this.#fill(concatBlocks(records.map(({ block }) => block)), version);
		const numbers = (): BigInt64Array => {
			const result = new BigInt64Array(rows);
			let row = 0;
			for (const { sn, block } of records) result.fill(BigInt(sn), row, (row += block.rows));
			return result;
		};
		return new Block(
			columns.map((column) => {
				if (column.name === "_tp_sn") return { ...column, column: new ColumnVector("i64", numbers()) };
				if (column.name !== "_tp_index_time") return { ...column, column: column.column.full() };
				return { ...column, column: new ColumnVector("i64", new BigInt64Array(rows).fill(BigInt(indexTime))) };
			}),
			rows,
		);
	}

	/** Gives rows that were written with another definition the columns that they do not have. */
	#fill(block: Block, version: number): Block {
		const { header } = block;
		if (sameColumns(header, this.#wanted)) return block;
		const key = `${version} ${header.map(({ name }) => name).join(" ")}`;
		let filler = this.#fillers.get(key);
		if (!filler) {
			filler = new DefaultsFiller(header, this.#wanted, this.#columns, this.#context, { fillers: true });
			this.#fillers.set(key, filler);
		}
		return filler.fill(block);
	}
}

const sameColumns = (a: Header, b: Header): boolean => a.length === b.length && a.every(({ name }, i) => name === b[i]!.name);
