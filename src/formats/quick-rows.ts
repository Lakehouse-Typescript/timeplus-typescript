import { type Column, ColumnLowCardinality, ColumnNullable, ColumnString } from "../columns/index.ts";
import type { ByteWriter } from "../common/bytes.ts";
import { type Kernels, kernels } from "../common/kernels/index.ts";
import { align, type CellTexts, cellTexts, SPARE } from "../serialization/cell-texts.ts";
import type { CellWriter, FormatSettings, TextMode } from "../serialization/index.ts";

/** So many rows are written at once: enough to be worth it, and few enough for the caches of the processor. */
const CHUNK = 1 << 12;
/** Fewer rows are written one after the other. */
const LEAST = 32;
/** The kernels keep the memory that they once had, so rows with long texts are written one after the other. */
const MOST_BYTES = 1 << 20;
/** The kernel copies what stands behind a row in one step. */
const LONGEST_TAIL = 16;
/** Numbers for each cell in the memory of the kernel. */
const CELL = 5;

/** What stands around the values, for formats in which that is the same in every row. */
export interface RowLayout {
	/** How values are written; `binary` is the way of `RowBinary`. */
	readonly mode: TextMode | "binary";
	/** For JSON that puts parts of values on lines of their own. */
	readonly indent?: number;
	/** What stands in front of each value. */
	readonly before: readonly Uint8Array[];
	readonly rowEnd: Uint8Array;
	readonly betweenRows: Uint8Array;
}

/** Whether the texts of a column take too much memory for the kernels. */
function isLarge(column: Column, start: number, end: number): boolean {
	const { nested = column } = column instanceof ColumnNullable ? column : {};
	if (nested instanceof ColumnString) return nested.offsets[end]! - nested.offsets[start]! > MOST_BYTES;
	const values = nested instanceof ColumnLowCardinality ? nested.dictionary : nested;
	return (values.byteSize() / Math.max(values.size, 1)) * (end - start) > MOST_BYTES;
}

/** Joins what stands between two values: the quote behind the one, the bytes of the format, and the quote in front of the other. */
function between(closing: number, bytes: readonly Uint8Array[], opening: number): Uint8Array {
	const all = bytes.flatMap((part) => [...part]);
	if (closing !== 0) all.unshift(closing);
	if (opening !== 0) all.push(opening);
	return Uint8Array.from(all);
}

/** Writes rows with their ends behind them, also behind the last one. */
function join(
	quick: Kernels,
	texts: readonly CellTexts[],
	{ before, rowEnd, betweenRows }: RowLayout,
	rows: number,
	output: ByteWriter,
): void {
	const fronts = texts.map(({ quote }, i) => between(i === 0 ? 0 : texts[i - 1]!.quote, [before[i]!], quote));
	const tail = between(texts.at(-1)!.quote, [rowEnd, betweenRows], 0);
	const constants = [...fronts, tail];
	let place = align(constants.reduce((size, bytes) => size + bytes.length, 0) + SPARE);
	let memory = quick.bytes(place + texts.reduce((size, cell) => size + align(cell.size), 0));

	const constantsAt: number[] = [];
	let at = 0;
	for (const bytes of constants) {
		constantsAt.push(at);
		memory.set(bytes, at);
		at += bytes.length;
	}
	const cells: number[] = [];
	let size = rows * at;
	for (const [i, cell] of texts.entries()) {
		for (const [j, { starts, ends, base, total }] of cell.write(quick, place).entries()) {
			cells.push(starts, ends, base, constantsAt[i]!, j === 0 ? fronts[i]!.length : 0);
			size += total;
		}
		place += align(cell.size);
	}

	const rowsAt = place + 4 * cells.length;
	memory = quick.bytes(rowsAt + size + SPARE);
	new Uint32Array(memory.buffer, place, cells.length).set(cells);
	const end = quick.run.rows_join(place, cells.length / CELL, rows, constantsAt.at(-1)!, tail.length, rowsAt);
	output.append(memory.subarray(rowsAt, end));
}

/**
 * Writes rows column by column, which is much faster than value by value. Returns how many rows it has written. The others are for the
 * caller, who also finds the error if one of their values cannot be written.
 */
export function writeQuickly(
	layout: RowLayout,
	writers: readonly CellWriter[],
	columns: readonly Column[],
	rows: number,
	hasRows: boolean,
	output: ByteWriter,
	settings: FormatSettings,
): number {
	const { mode, indent, rowEnd, betweenRows } = layout;
	if (mode === "binary" || rows < LEAST || columns.length === 0 || rowEnd.length + betweenRows.length >= LONGEST_TAIL) return 0;
	const quick = kernels();
	if (!quick) return 0;
	let row = 0;
	while (rows - row >= LEAST) {
		const end = Math.min(row + CHUNK, rows);
		if (columns.some((column) => isLarge(column, row, end))) return row;
		let texts: CellTexts[];
		try {
			texts = columns.map((column, i) => cellTexts(writers[i]!, mode, column, row, end, settings, indent));
		} catch {
			return row;
		}
		if (row > 0 || hasRows) output.append(betweenRows);
		join(quick, texts, layout, end - row, output);
		output.length -= betweenRows.length;
		row = end;
	}
	return row;
}
