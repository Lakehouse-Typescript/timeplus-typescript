import { type Column, ColumnArray, ColumnNullable, ColumnString, ColumnTuple } from "../columns/index.ts";
import { fixedWidth } from "../processors/hash-table/packing.ts";

/** How much memory Proton takes for what a dictionary holds. `system.dictionaries` shows it, and load factors depend on it. */

const PAGE = 4096;
const LARGEST_DOUBLING = 128 << 20;

/** Bytes that are kept free behind each piece of memory for strings. */
const CHUNK_PADDING = 15;

/** Strings that lie one after the other in pieces of growing size. */
export class ArenaSize {
	bytes = PAGE;
	#piece = PAGE;
	#free = PAGE - CHUNK_PADDING;

	add(length: number): void {
		if (length > this.#free) {
			const least = length + CHUNK_PADDING;
			const isSmall = this.#piece < LARGEST_DOUBLING;
			const size = isSmall ? Math.max(least, 2 * this.#piece) : Math.ceil(least / LARGEST_DOUBLING) * LARGEST_DOUBLING;
			this.#piece = Math.ceil(size / PAGE) * PAGE;
			this.bytes += this.#piece;
			this.#free = this.#piece - CHUNK_PADDING;
		}
		this.#free -= length;
	}
}

/** Largest string that lies in a {@link PoolSize}. */
const LARGEST_POOLED = 65536;

/** Strings whose places are used again when they go. Each takes a power of two. */
export class PoolSize {
	readonly #arena = new ArenaSize();
	/** Free places by the logarithm of their size. */
	readonly #free = new Int32Array(17);

	static #degreeOf(length: number): number {
		return length <= 8 ? 3 : 32 - Math.clz32(length - 1);
	}

	get bytes(): number {
		return this.#arena.bytes;
	}

	add(length: number): void {
		if (length > LARGEST_POOLED) return;
		const degree = PoolSize.#degreeOf(length);
		if (this.#free[degree]! > 0) this.#free[degree]!--;
		else this.#arena.add(1 << degree);
	}

	remove(length: number): void {
		if (length <= LARGEST_POOLED) this.#free[PoolSize.#degreeOf(length)]!++;
	}
}

/** Adds the strings of some columns, one row after the other. Nulls take no place. `tables` says for each row which of the arenas it is. */
export function addStrings(
	arenas: readonly ArenaSize[],
	tables: Uint8Array,
	columns: readonly (Column | undefined)[],
	start: number,
	end: number,
): void {
	const texts = columns.flatMap((column) => {
		const plain = column instanceof ColumnNullable ? column.nested : column;
		const nulls = column instanceof ColumnNullable ? column.nulls : undefined;
		return plain instanceof ColumnString ? [{ offsets: plain.offsets, nulls }] : [];
	});
	if (texts.length === 0) return;
	for (let row = start; row < end; row++) {
		const arena = arenas[tables[row]!]!;
		for (const { offsets, nulls } of texts) if (!nulls || nulls[row] === 0) arena.add(offsets[row + 1]! - offsets[row]!);
	}
}

export const sumOf = (arenas: readonly ArenaSize[]): number => arenas.reduce((sum, { bytes }) => sum + bytes, 0);

const upTo = (value: number, step: number): number => Math.ceil(value / step) * step;

/** An array that has grown to hold so many elements. */
export function arraySize(elementSize: number, count: number): { readonly capacity: number; readonly bytes: number } {
	const padding = upTo(upTo(64, elementSize), 16) + upTo(63, elementSize);
	const needed = count * elementSize + padding;
	const first = upTo(PAGE, elementSize);
	const bytes = needed <= first ? first : first * 2 ** Math.ceil(Math.log2(needed / first));
	return { capacity: count === 0 ? 0 : Math.floor((bytes - padding) / elementSize), bytes: count === 0 ? 0 : bytes };
}

/** Bytes of a column that was filled block by block. */
export function columnSize(column: Column): number {
	const sized = (elementSize: number, count: number): number =>
		count === 0 ? 0 : 2 ** Math.ceil(Math.log2(count * elementSize + upTo(upTo(64, elementSize), 16) + upTo(63, elementSize)));
	const offsets = sized(8, column.size);
	if (column instanceof ColumnNullable) return columnSize(column.nested) + sized(1, column.size);
	if (column instanceof ColumnArray) return columnSize(column.data) + offsets;
	if (column instanceof ColumnTuple) return column.elements.reduce((sum, part) => sum + columnSize(part), 0);
	if (column instanceof ColumnString) return sized(1, column.offsets[column.size]! - column.offsets[0]! + column.size) + offsets;
	return sized(fixedWidth(column), column.size);
}

/** How many arrays a column consists of. */
function arraysOf(column: Column): number {
	if (column instanceof ColumnNullable) return arraysOf(column.nested) + 1;
	if (column instanceof ColumnArray) return arraysOf(column.data) + 1;
	if (column instanceof ColumnTuple) return column.elements.reduce((sum, part) => sum + arraysOf(part), 0);
	return column instanceof ColumnString ? 2 : 1;
}

/** Bytes of a block, with what describes its columns and their arrays. */
export function blockSize(columns: readonly Column[]): number {
	return columns.reduce((sum, column) => sum + columnSize(column) + 24 * arraysOf(column) + 80, 96);
}

/** Bytes of a value of an attribute where it is kept. */
export function valueSize(column: Column): number {
	const plain = column instanceof ColumnNullable ? column.nested : column;
	if (plain instanceof ColumnString) return 16;
	return plain instanceof ColumnArray ? 24 : fixedWidth(plain);
}
