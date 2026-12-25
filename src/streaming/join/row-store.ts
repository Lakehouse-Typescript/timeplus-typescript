import { type Column, concatColumns } from "../../columns/index.ts";
import type { Header } from "../../common/block.ts";
import type { ByteReader, ByteWriter } from "../../common/bytes.ts";
import type { DataType } from "../../types/index.ts";
import { loadColumn, saveColumn } from "../state-columns.ts";

/** Stands for a row that is not there. */
export const NO_ROW = -1;

/** Blocks are put together until they have this many rows. */
const LARGE_BLOCK = 65536;

interface StoredBlock {
	/** Number of the first row. */
	readonly first: number;
	/** Number after the last row. */
	readonly end: number;
	readonly columns: readonly Column[];
}

/** Rows that come in small blocks, numbered from 0, and that can be taken out by number. */
export class RowStore {
	readonly types: readonly DataType[];
	#blocks: StoredBlock[] = [];
	/** Number of rows, with those that nobody needs any more. */
	rows = 0;
	/** How many rows nobody needs any more. */
	unused = 0;
	byteSize = 0;

	constructor(types: readonly DataType[]) {
		this.types = types;
	}

	/** Returns the number of the first row. The columns must be full. */
	add(columns: readonly Column[], rows: number): number {
		const first = this.rows;
		if (rows === 0) return first;
		this.rows += rows;
		for (const column of columns) this.byteSize += column.byteSize();
		const blocks = this.#blocks;
		blocks.push({ first, end: first + rows, columns });
		// Blocks of about the same size are put together, so that each row is copied only a few times.
		for (let last = blocks.length - 1; last > 0; last--) {
			const [before, after] = [blocks[last - 1]!, blocks[last]!];
			if (before.end - before.first > 2 * (after.end - after.first) || after.end - before.first > LARGE_BLOCK) break;
			const joined = before.columns.map((column, i) => concatColumns([column, after.columns[i]!]));
			blocks.splice(last - 1, 2, { first: before.first, end: after.end, columns: joined });
		}
		return first;
	}

	/** The block that a row is in. */
	block(row: number): StoredBlock {
		const blocks = this.#blocks;
		let low = 0;
		let high = blocks.length - 1;
		while (low < high) {
			const middle = (low + high + 1) >>> 1;
			if (blocks[middle]!.first <= row) low = middle;
			else high = middle - 1;
		}
		return blocks[low]!;
	}

	clear(): void {
		this.#blocks = [];
		this.rows = 0;
		this.unused = 0;
		this.byteSize = 0;
	}

	/** More rows are unused than used, and it is worth to throw them away. */
	get isSparse(): boolean {
		return this.unused > 4096 && this.unused * 2 > this.rows;
	}
}

/** Rows chosen from one or several stores, whose columns can be taken one by one. */
export class Selection {
	readonly #types: readonly DataType[];
	readonly #parts: { readonly columns: readonly Column[]; readonly rows: Int32Array }[] = [];
	/** Where each row is among those of all parts, if they are not in order. */
	readonly #places: Int32Array | undefined;
	readonly count: number;

	/** Row `i` is `rows[i]` of `stores[from[i]]`, or of the first store. {@link NO_ROW} gives the default values. */
	constructor(types: readonly DataType[], stores: readonly RowStore[], rows: Int32Array, from?: Uint32Array) {
		const count = rows.length;
		this.count = count;
		this.#types = types;
		const parts: { readonly block: StoredBlock; count: number }[] = [];
		const numbers = new Map<StoredBlock, number>();
		const partOf = new Int32Array(count);
		let last: StoredBlock | undefined;
		let lastStore = 0;
		let part = 0;
		let missing = 0;
		for (let i = 0; i < count; i++) {
			const row = rows[i]!;
			if (row === NO_ROW) {
				partOf[i] = NO_ROW;
				missing++;
				continue;
			}
			const store = from ? from[i]! : 0;
			if (last === undefined || store !== lastStore || row < last.first || row >= last.end) {
				last = stores[store]!.block(row);
				lastStore = store;
				const known = numbers.get(last);
				part = known ?? parts.length;
				if (known === undefined) {
					numbers.set(last, part);
					parts.push({ block: last, count: 0 });
				}
			}
			partOf[i] = part;
			parts[part]!.count++;
		}
		if (parts.length === 1) {
			const { block } = parts[0]!;
			this.#parts.push({ columns: block.columns, rows: block.first === 0 ? rows : rows.map((row) => (row < 0 ? row : row - block.first)) });
			return;
		}
		if (parts.length === 0) return;
		const starts: number[] = [];
		let start = 0;
		for (const { count: size } of parts) {
			starts.push(start);
			start += size;
		}
		const lists = parts.map(({ count: size }) => new Int32Array(size));
		const filled = new Uint32Array(parts.length);
		const places = new Int32Array(count);
		let isOrdered = missing === 0;
		for (let i = 0; i < count; i++) {
			const which = partOf[i]!;
			if (which === NO_ROW) {
				places[i] = NO_ROW;
				continue;
			}
			const at = filled[which]!++;
			lists[which]![at] = rows[i]! - parts[which]!.block.first;
			places[i] = starts[which]! + at;
			if (places[i] !== i) isOrdered = false;
		}
		for (const [i, { block }] of parts.entries()) this.#parts.push({ columns: block.columns, rows: lists[i]! });
		if (!isOrdered) this.#places = places;
	}

	column(position: number): Column {
		const parts = this.#parts;
		if (parts.length === 0) return this.#types[position]!.defaults(this.count).full();
		const columns = parts.map((part) => part.columns[position]!.gather(part.rows));
		if (columns.length === 1) return columns[0]!;
		const joined = concatColumns(columns);
		return this.#places ? joined.gather(this.#places) : joined;
	}
}

/** Writes rows into a saved state. */
export function saveRows(output: ByteWriter, header: Header, columns: readonly Column[], rows: number): void {
	output.varUInt(rows);
	if (rows > 0) for (const [i, { type }] of header.entries()) saveColumn(output, type, columns[i]!);
}

export function loadRows(input: ByteReader, header: Header): { columns: Column[]; rows: number } {
	const rows = input.varUInt();
	return { columns: header.map(({ type }) => (rows > 0 ? loadColumn(input, type, rows) : type.defaults(0).full())), rows };
}
