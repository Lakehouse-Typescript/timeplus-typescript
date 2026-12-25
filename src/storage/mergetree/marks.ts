import type { ByteWriter } from "../../common/bytes.ts";
import { DbError } from "../../common/errors.ts";

/** Marks `[begin, end)` of a part. */
export interface MarkRange {
	readonly begin: number;
	readonly end: number;
}

export const countMarks = (ranges: readonly MarkRange[]): number => ranges.reduce((total, { begin, end }) => total + end - begin, 0);

/** How many rows each granule has. Granules are the smallest pieces that can be read; a mark says where each one starts. */
export class Granularity {
	/** Row behind the last one of each granule. */
	readonly #ends: number[];

	constructor(rows: Iterable<number> = []) {
		this.#ends = [];
		for (const count of rows) this.append(count);
	}

	get marks(): number {
		return this.#ends.length;
	}

	/** Marks without the final one, which has no rows behind it. */
	get granules(): number {
		return this.hasFinalMark ? this.marks - 1 : this.marks;
	}

	get hasFinalMark(): boolean {
		return this.marks > 0 && this.rowsOf(this.marks - 1) === 0;
	}

	get rows(): number {
		return this.#ends[this.#ends.length - 1] ?? 0;
	}

	rowsOf(mark: number): number {
		return this.#ends[mark]! - this.start(mark);
	}

	/** First row of a granule. */
	start(mark: number): number {
		return mark === 0 ? 0 : this.#ends[mark - 1]!;
	}

	rowsIn(begin: number, end: number): number {
		return end <= begin ? 0 : this.#ends[end - 1]! - this.start(begin);
	}

	rowsInRanges(ranges: readonly MarkRange[]): number {
		return ranges.reduce((total, { begin, end }) => total + this.rowsIn(begin, end), 0);
	}

	/** The granule that has a row. */
	markOf(row: number): number {
		let low = 0;
		let high = this.marks;
		while (low < high) {
			const middle = (low + high) >>> 1;
			if (this.#ends[middle]! <= row) low = middle + 1;
			else high = middle;
		}
		return low;
	}

	append(rows: number): void {
		this.#ends.push(this.rows + rows);
	}

	addToLast(rows: number): void {
		if (this.#ends.length === 0) this.#ends.push(0);
		this.#ends[this.#ends.length - 1]! += rows;
	}

	/** Changes the rows of the last granule. */
	setLast(rows: number): void {
		this.pop();
		this.append(rows);
	}

	pop(): void {
		this.#ends.pop();
	}
}

/** What the name of a file with marks says about it: `.mrk`, `.mrk2`, `.cmrk2`, `.mrk3`, `.cmrk3`. */
export interface MarkType {
	/** The rows of each granule are written next to the mark. */
	readonly adaptive: boolean;
	readonly compressed: boolean;
	/** All columns are in one file. */
	readonly compact: boolean;
}

export function markExtension({ adaptive, compressed, compact }: MarkType): string {
	return `.${compressed ? "c" : ""}mrk${compact ? "3" : adaptive ? "2" : ""}`;
}

/** Finds the type of the marks of a part from the names of its files. */
export function findMarkType(files: Iterable<string>): MarkType | undefined {
	for (const name of files) {
		const match = /\.(c?)mrk([23]?)$/.exec(name);
		if (match) return { compressed: match[1] === "c", adaptive: match[2] !== "", compact: match[2] === "3" };
	}
	return undefined;
}

/** Places in a file of compressed blocks: where a block starts, and where in its content. One for each mark and column. */
export class Marks {
	readonly columns: number;
	readonly #places: Float64Array;

	constructor(columns: number, places: Float64Array) {
		this.columns = columns;
		this.#places = places;
	}

	get count(): number {
		return this.#places.length / (2 * this.columns);
	}

	block(mark: number, column = 0): number {
		return this.#places[2 * (mark * this.columns + column)]!;
	}

	inside(mark: number, column = 0): number {
		return this.#places[2 * (mark * this.columns + column) + 1]!;
	}

	/** Reads a file of marks that is not compressed any more; also gives the rows of granules if they are in it. */
	static read(bytes: Uint8Array, columns: number, adaptive: boolean, path: string): { marks: Marks; rows: number[] } {
		const width = 16 * columns + (adaptive ? 8 : 0);
		const count = bytes.length / width;
		if (!Number.isInteger(count)) {
			throw new DbError("CANNOT_READ_ALL_DATA", `Cannot read all marks from file ${path}`);
		}
		const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
		const word = (offset: number): number => view.getUint32(offset, true) + view.getUint32(offset + 4, true) * 2 ** 32;
		const places = new Float64Array(2 * columns * count);
		const rows: number[] = [];
		for (let mark = 0; mark < count; mark++) {
			const start = mark * width;
			for (let i = 0; i < 2 * columns; i++) places[mark * 2 * columns + i] = word(start + 8 * i);
			if (adaptive) rows.push(word(start + 16 * columns));
		}
		return { marks: new Marks(columns, places), rows };
	}
}

/** Writes a number that is not negative and fits a JavaScript number as 64 bits. */
export function writeWord(output: ByteWriter, value: number): void {
	output.u32(value % 2 ** 32);
	output.u32(Math.floor(value / 2 ** 32));
}
