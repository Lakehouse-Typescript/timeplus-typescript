import { type Column, ColumnNullable, ColumnString, ColumnVector } from "../../columns/index.ts";
import { keyCompare } from "../sort/compare.ts";

/**
 * Marks with 1 the rows in which one of the columns has another value than in the row before. `before` has the columns whose last rows
 * come before the first one; without it the first row is marked.
 */
export function markChanges(columns: readonly Column[], rows: number, before: readonly Column[] | undefined): Uint8Array {
	const marks = new Uint8Array(rows);
	if (rows === 0) return marks;
	if (!before || columns.some((column, i) => column.compare(0, before[i]!, before[i]!.size - 1, 1) !== 0)) marks[0] = 1;
	for (const column of columns) markColumn(column, marks);
	return marks;
}

function markTexts({ offsets, chars }: ColumnString, marks: Uint8Array): void {
	let start = offsets[0]!;
	let middle = offsets[1]!;
	for (let row = 1; row < marks.length; row++) {
		const end = offsets[row + 1]!;
		if (end - middle !== middle - start) marks[row] = 1;
		else if (marks[row] === 0) {
			let place = middle;
			while (place < end && chars[place] === chars[place - middle + start]) place++;
			if (place < end) marks[row] = 1;
		}
		start = middle;
		middle = end;
	}
}

function markColumn(column: Column, marks: Uint8Array): void {
	const rows = marks.length;
	if (column instanceof ColumnNullable) {
		const { nested, nulls } = column;
		const inner = new Uint8Array(rows);
		markColumn(nested, inner);
		for (let row = 1; row < rows; row++) {
			if (nulls[row] !== nulls[row - 1] || (nulls[row] === 0 && inner[row] !== 0)) marks[row] = 1;
		}
		return;
	}
	if (column instanceof ColumnVector) {
		const { kind, data } = column;
		if (kind === "u64" || kind === "i64") {
			const words = new Int32Array(data.buffer, data.byteOffset, rows * 2);
			for (let row = 1; row < rows; row++) {
				if (words[2 * row] !== words[2 * row - 2] || words[2 * row + 1] !== words[2 * row - 1]) marks[row] = 1;
			}
			return;
		}
		const numbers = data as Float64Array;
		for (let row = 1; row < rows; row++) {
			const value = numbers[row]!;
			const last = numbers[row - 1]!;
			if (value !== last && !(Number.isNaN(value) && Number.isNaN(last))) marks[row] = 1;
		}
		return;
	}
	if (column instanceof ColumnString) {
		markTexts(column, marks);
		return;
	}
	const compare = keyCompare({ column, direction: 1, nullsDirection: 1 });
	for (let row = 1; row < rows; row++) if (marks[row] === 0 && compare(row, row - 1) !== 0) marks[row] = 1;
}
