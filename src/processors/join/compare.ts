import { type Column, ColumnVector } from "../../columns/index.ts";
import { type RadixKeys, radixKeys } from "../sort/radix.ts";

/** Compares places of two columns. */
export type Compare = (left: number, right: number) => number;

/** The words to compare a column by. Both zeros are the same. */
export function comparableWords(column: Column): RadixKeys | undefined {
	if (column instanceof ColumnVector && (column.kind === "f32" || column.kind === "f64")) {
		return radixKeys(
			new ColumnVector(
				column.kind,
				(column.data as Float64Array).map((value) => value + 0),
			),
			1,
			true,
		);
	}
	return radixKeys(column, 1, true);
}

export function comparison(left: Column, right: Column, a = comparableWords(left), b = comparableWords(right)): Compare {
	if (!a || !b) return (i, j) => left.compare(i, right, j, 1);
	const { low: aLow, high: aHigh } = a;
	const { low: bLow, high: bHigh } = b;
	if (!aHigh || !bHigh) return (i, j) => aLow[i]! - bLow[j]!;
	return (i, j) => aHigh[i]! - bHigh[j]! || aLow[i]! - bLow[j]!;
}
