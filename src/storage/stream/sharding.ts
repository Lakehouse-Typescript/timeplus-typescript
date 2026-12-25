import { type Column, ColumnLowCardinality, ColumnNullable, ColumnString, ColumnVector } from "../../columns/index.ts";
import { Block, type Header } from "../../common/block.ts";
import { DbError } from "../../common/errors.ts";
import type { ActionsDag } from "../../interpreter/actions.ts";
import type { Expression } from "../../parser/index.ts";
import { runActions } from "../mergetree/blocks.ts";

/** Rows that go into one record of the log of a shard. */
export interface ShardedBlock {
	readonly shard: number;
	readonly block: Block;
}

/** How large a record may be. */
export interface RecordLimits {
	readonly rows: number;
	readonly bytes: number;
}

/** Adds the bytes that each row takes in memory. */
function addSizes(sizes: Float64Array, column: Column): void {
	if (column instanceof ColumnVector) {
		const { BYTES_PER_ELEMENT } = column.data;
		for (let row = 0; row < sizes.length; row++) sizes[row]! += BYTES_PER_ELEMENT;
	} else if (column instanceof ColumnString) {
		const { offsets } = column;
		for (let row = 0; row < sizes.length; row++) sizes[row]! += offsets[row + 1]! - offsets[row]! + 9;
	} else if (column instanceof ColumnNullable) {
		addSizes(sizes, column.nested);
		for (let row = 0; row < sizes.length; row++) sizes[row]!++;
	} else {
		for (let row = 0; row < sizes.length; row++) sizes[row]! += column.slice(row, row + 1).byteSize();
	}
}

function rowSizes({ columns, rows }: Block): Float64Array {
	const sizes = new Float64Array(rows);
	for (const { column } of columns) addSizes(sizes, column.full());
	return sizes;
}

const byteSize = ({ columns }: Block): number => columns.reduce((sum, { column }) => sum + column.byteSize(), 0);

function pickRows(block: Block, rows: Int32Array): Block {
	return new Block(
		block.columns.map((column) => ({ ...column, column: column.column.gather(rows) })),
		rows.length,
	);
}

/** Cuts a block into pieces for one shard. A row that is too large on its own still makes a piece. */
function cut(block: Block, shard: number, limits: RecordLimits): ShardedBlock[] {
	const { rows } = block;
	if (rows === 1 || (rows <= limits.rows && byteSize(block) <= limits.bytes)) return [{ shard, block }];
	const sizes = rowSizes(block);
	const pieces: ShardedBlock[] = [];
	let start = 0;
	let bytes = 0;
	const add = (end: number): void => {
		pieces.push({ shard, block: block.slice(start, end) });
	};
	for (let row = 0; row < rows; row++) {
		const size = sizes[row]!;
		if (row > start && (row - start >= limits.rows || bytes + size > limits.bytes)) {
			add(row);
			start = row;
			bytes = 0;
		}
		bytes += size;
	}
	add(rows);
	return pieces;
}

interface Piece {
	readonly shard: number;
	readonly rows: number[];
	bytes: number;
}

/** Sends each row to its shard, and cuts what each shard gets into pieces, which come in the order of their first rows. */
function scatter(block: Block, shards: ArrayLike<number>, limits: RecordLimits): ShardedBlock[] {
	const sizes = rowSizes(block);
	const pieces: Piece[] = [];
	const open = new Map<number, Piece>();
	for (let row = 0; row < block.rows; row++) {
		const shard = shards[row]!;
		const size = sizes[row]!;
		let piece = open.get(shard);
		if (!piece || piece.rows.length >= limits.rows || piece.bytes + size > limits.bytes) {
			piece = { shard, rows: [], bytes: 0 };
			open.set(shard, piece);
			pieces.push(piece);
		}
		piece.rows.push(row);
		piece.bytes += size;
	}
	return pieces.map(({ shard, rows }) => ({ shard, block: pickRows(block, Int32Array.from(rows)) }));
}

/** The remainders of whole numbers. Negative ones count as the large numbers that have the same bits. */
function remainders(column: Column, count: number): Uint32Array {
	const found = new Uint32Array(column.size);
	if (!(column instanceof ColumnVector)) throw new DbError("TYPE_MISMATCH", "Selector column is not an integer type");
	const { data, kind } = column;
	switch (kind) {
		case "u8":
		case "u16":
		case "u32":
			for (let i = 0; i < found.length; i++) found[i] = (data[i] as number) % count;
			return found;
		case "i8":
		case "i16":
		case "i32":
			// Numbers with fewer than 32 bits get 32 of them first.
			for (let i = 0; i < found.length; i++) found[i] = ((data[i] as number) >>> 0) % count;
			return found;
		case "u64":
		case "i64": {
			const { words } = column;
			const carry = 2 ** 32 % count;
			for (let i = 0; i < found.length; i++) {
				found[i] = (((words[2 * i + 1]! >>> 0) % count) * carry + ((words[2 * i]! >>> 0) % count)) % count;
			}
			return found;
		}
		default:
			throw new DbError("TYPE_MISMATCH", "Selector column is not an integer type");
	}
}

/** Which shard of a stream each row belongs to: the second argument of `Stream(shards, expression)` */
export class Sharding {
	readonly count: number;
	readonly expression: Expression;
	readonly #actions: ActionsDag;
	readonly #column: string;
	/** Rows go to any shard. */
	readonly isRandom: boolean;
	#next = 0;

	constructor(count: number, expression: Expression, actions: ActionsDag, column: string) {
		this.count = count;
		this.expression = expression;
		this.#actions = actions;
		this.#column = column;
		this.isRandom = expression.kind === "function" && expression.name.toLowerCase() === "rand";
	}

	/** Name of the column with the value of the expression. */
	get column(): string {
		return this.#column;
	}

	/** The same rows always go to the same shard. */
	get isDeterministic(): boolean {
		return this.#actions.nodes.every(({ deterministic }) => deterministic);
	}

	/** Columns that the expression needs. */
	get required(): Header {
		return this.#actions.required;
	}

	/** The values of the expression. */
	evaluate(block: Block): Column {
		return runActions(this.#actions, block).find(this.#column)!.column;
	}

	/** The shard of each value of the expression. */
	shardsOf(values: Column): Uint32Array {
		const full = values.full();
		return remainders(full instanceof ColumnLowCardinality ? full.decode() : full, this.count);
	}

	split(block: Block, limits: RecordLimits): ShardedBlock[] {
		if (this.count > 1 && !this.isRandom) {
			return scatter(block, this.shardsOf(this.evaluate(block)), limits);
		}
		const shard = this.#next % this.count;
		this.#next = (this.#next + 1) % 2 ** 32;
		return cut(block, shard, limits);
	}
}
