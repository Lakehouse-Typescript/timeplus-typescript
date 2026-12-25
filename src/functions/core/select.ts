import {
	allocateVector,
	type Column,
	ColumnConst,
	ColumnNullable,
	ColumnTuple,
	ColumnVector,
	concatColumns,
	type VectorKind,
	vectorWidth,
} from "../../columns/index.ts";
import { dataOf } from "./define.ts";

/** Puts a column together from rows of several columns. The loops go by the width of the values only, so that each sees one kind of array. */

/** For each row the number of the source. */
export type Choice = Uint8Array | Uint16Array;

/** Without a branch, because conditions are often hard to foresee. */
function pick1(choice: Choice, a: Uint8Array, b: Uint8Array, out: Uint8Array): void {
	for (let row = 0; row < out.length; row++) {
		const mask = -choice[row]!;
		out[row] = (a[row]! & ~mask) | (b[row]! & mask);
	}
}

function pick2(choice: Choice, a: Uint16Array, b: Uint16Array, out: Uint16Array): void {
	for (let row = 0; row < out.length; row++) {
		const mask = -choice[row]!;
		out[row] = (a[row]! & ~mask) | (b[row]! & mask);
	}
}

function pick4(choice: Choice, a: Int32Array, b: Int32Array, out: Int32Array): void {
	for (let row = 0; row < out.length; row++) {
		const mask = -choice[row]!;
		out[row] = (a[row]! & ~mask) | (b[row]! & mask);
	}
}

/** Values of 64 bits as pairs of words. */
function pick8(choice: Choice, a: Int32Array, b: Int32Array, out: Int32Array): void {
	for (let row = 0; 2 * row < out.length; row++) {
		const mask = -choice[row]!;
		out[2 * row] = (a[2 * row]! & ~mask) | (b[2 * row]! & mask);
		out[2 * row + 1] = (a[2 * row + 1]! & ~mask) | (b[2 * row + 1]! & mask);
	}
}

type View = Uint8Array | Uint16Array | Int32Array;
const views = { 1: Uint8Array, 2: Uint16Array, 4: Int32Array, 8: Int32Array } as const;

/** The memory of an array as integers of the same width, repeated if there is only one value. */
function viewOf(
	data: { buffer: ArrayBufferLike; byteOffset: number; length: number },
	width: 1 | 2 | 4 | 8,
	isConst: boolean,
	rows: number,
): View {
	const View = views[width];
	const perValue = width === 8 ? 2 : 1;
	const view = new View(data.buffer as ArrayBuffer, data.byteOffset, data.length * perValue);
	if (!isConst) return view;
	const values = new View(rows * perValue).fill(view[0]!);
	if (perValue === 2) for (let row = 0; row < rows; row++) values[2 * row + 1] = view[1]!;
	return values;
}

function pickVectors(choice: Choice, sources: readonly Column[], kind: VectorKind, rows: number): Column {
	const width = vectorWidth[kind] as 1 | 2 | 4 | 8;
	const result = allocateVector(kind, rows);
	const inputs = sources.map((source) => viewOf((dataOf(source) as ColumnVector).data, width, source.isConst, rows));
	const out = viewOf(result, width, false, rows);
	const pick = { 1: pick1, 2: pick2, 4: pick4, 8: pick8 }[width] as (choice: Choice, a: View, b: View, out: View) => void;
	pick(choice, inputs[0]!, inputs[1]!, out);
	// With more than two sources, each step decides between what is there and the next source.
	for (let i = 2; i < inputs.length; i++) {
		const isNext = new Uint8Array(rows);
		for (let row = 0; row < rows; row++) isNext[row] = choice[row] === i ? 1 : 0;
		pick(isNext, out, inputs[i]!, out);
	}
	return new ColumnVector(kind, result);
}

/**
 * Takes each row from one of the columns, which all have the same structure and may be constant: row `i` comes from
 * `sources[choice[i]]`.
 */
export function selectRows(choice: Choice, sources: readonly Column[], rows: number): Column {
	if (sources.length === 1) return sources[0]!;
	const data = sources.map(dataOf);
	const [first] = data as [Column];
	if (first instanceof ColumnVector) return pickVectors(choice, sources, first.kind, rows);
	const alike = (get: (column: Column) => Column) =>
		sources.map((source, i) => (source.isConst ? new ColumnConst(get(data[i]!), rows) : get(data[i]!)));
	if (first instanceof ColumnNullable) {
		const nested = selectRows(
			choice,
			alike((column) => (column as ColumnNullable).nested),
			rows,
		);
		const nulls = selectRows(
			choice,
			alike((column) => new ColumnVector("u8", (column as ColumnNullable).nulls)),
			rows,
		);
		return new ColumnNullable(nested.full(), (nulls.full() as ColumnVector).data as Uint8Array);
	}
	if (first instanceof ColumnTuple) {
		const elements = first.elements.map((_, position) =>
			selectRows(
				choice,
				alike((column) => (column as ColumnTuple).elements[position]!),
				rows,
			).full(),
		);
		return new ColumnTuple(elements, rows);
	}
	// Put all sources one after another, and take the rows from there.
	const starts = new Uint32Array(sources.length);
	const steps = new Uint32Array(sources.length);
	for (let i = 0, start = 0; i < sources.length; i++) {
		starts[i] = start;
		steps[i] = sources[i]!.isConst ? 0 : 1;
		start += data[i]!.size;
	}
	const taken = new Uint32Array(rows);
	for (let row = 0; row < rows; row++) {
		const source = choice[row]!;
		taken[row] = starts[source]! + row * steps[source]!;
	}
	return concatColumns(data).gather(taken);
}
