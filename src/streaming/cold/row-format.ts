import {
	type Column,
	ColumnArray,
	ColumnFixedString,
	ColumnLowCardinality,
	ColumnNullable,
	ColumnString,
	ColumnVector,
	ColumnWide,
	concatColumns,
} from "../../columns/index.ts";
import type { ByteReader, ByteWriter } from "../../common/bytes.ts";
import { readValues } from "../../dictionaries/row-bytes.ts";
import { serializeKeys } from "../../processors/hash-table/packing.ts";
import type { DataType } from "../../types/index.ts";
import { loadColumn, saveColumn } from "../state-columns.ts";

/** Whether {@link readValues} can read the values of a column. */
function isPlain(column: Column): boolean {
	if (column instanceof ColumnNullable) return isPlain(column.nested);
	if (column instanceof ColumnLowCardinality) return isPlain(column.dictionary);
	if (column instanceof ColumnArray) return isPlain(column.data);
	return [ColumnVector, ColumnWide, ColumnString, ColumnFixedString].some((kind) => column instanceof kind);
}

/** Writes rows, some of them, as bytes. */
export type WriteRows = (output: ByteWriter, start: number, end: number) => void;

/** Writes rows of some columns so that a few of them can be read without the others. */
export class RowFormat {
	readonly #types: readonly DataType[];
	/** Columns whose values are written row by row; the others are written as columns, which takes longer for a few rows. */
	readonly #plain: number[] = [];
	readonly #others: number[] = [];

	constructor(types: readonly DataType[]) {
		this.#types = types;
		for (const [i, type] of types.entries()) (isPlain(type.createColumn()) ? this.#plain : this.#others).push(i);
	}

	writer(columns: readonly Column[], rows: number): WriteRows {
		const { chars, offsets } = serializeKeys(
			this.#plain.map((i) => columns[i]!),
			rows,
		);
		return (output, start, end) => {
			for (let row = start; row < end; row++) {
				output.u32(offsets[row + 1]! - offsets[row]!);
				output.appendRange(chars, offsets[row]!, offsets[row + 1]!);
			}
			for (const i of this.#others) saveColumn(output, this.#types[i]!, columns[i]!.slice(start, end));
		};
	}

	/** Reads `counts[i]` rows from each input. All inputs have the same bytes. */
	read(inputs: readonly ByteReader[], counts: readonly number[]): Column[] {
		const places: number[] = [];
		for (const [i, input] of inputs.entries()) {
			for (let row = 0; row < counts[i]!; row++) {
				const length = input.u32();
				places.push(input.position);
				input.position += length;
			}
		}
		const starts = Uint32Array.from(places);
		const columns = new Array<Column>(this.#types.length);
		for (const i of this.#plain) columns[i] = readValues(this.#types[i]!.createColumn(), inputs[0]!.bytes, starts);
		const parts = this.#others.map((): Column[] => []);
		for (const [at, input] of inputs.entries()) {
			for (const [part, i] of this.#others.entries()) parts[part]!.push(loadColumn(input, this.#types[i]!, counts[at]!));
		}
		for (const [part, i] of this.#others.entries()) columns[i] = concatColumns(parts[part]!);
		return columns;
	}
}
