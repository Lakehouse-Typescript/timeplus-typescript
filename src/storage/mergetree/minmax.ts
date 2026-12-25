import { type Column, ColumnLowCardinality, ColumnNullable, ColumnTuple, ColumnVector, type NumberArray } from "../../columns/index.ts";
import type { NameAndType } from "../../common/block.ts";
import { ByteReader, ByteWriter } from "../../common/bytes.ts";
import { escapeFileName } from "../file-name.ts";
import { type Bound, boundLess, isValue, POSITIVE, Range, toBound } from "./fields.ts";
import { readCells, writeValue } from "./values.ts";

/** The least and the greatest value of a column. Null counts as greater than all values, and nan does not count. */
export function extremes(column: Column): [least: Bound, greatest: Bound] {
	const full = column.full();
	if (full instanceof ColumnNullable) {
		const mask = full.nulls.map((flag) => flag ^ 1);
		let count = 0;
		for (const flag of mask) count += flag;
		if (count === 0) return [POSITIVE, POSITIVE];
		const [least, greatest] = extremes(full.nested.filter(mask, count));
		return [least, count < full.size ? POSITIVE : greatest];
	}
	if (full instanceof ColumnLowCardinality) {
		const used = new Uint8Array(full.dictionary.size);
		for (const index of full.indexes) used[index] = 1;
		return extremes(
			full.dictionary.filter(
				used,
				used.reduce((total, flag) => total + flag, 0),
			),
		);
	}
	if (full instanceof ColumnTuple) {
		const pairs = full.elements.map((element) => extremes(element).map((bound) => (isValue(bound) ? bound : null)));
		return [pairs.map((pair) => pair[0]!), pairs.map((pair) => pair[1]!)];
	}
	if (full.size === 0) {
		const none = full.gather(Int32Array.of(-1)).get(0);
		return [none, none];
	}
	if (full instanceof ColumnVector) {
		if (full.kind !== "u64" && full.kind !== "i64") return numberExtremes(full.data as NumberArray);
		return wideExtremes(full.words, full.kind === "i64").map((row) => full.get(row)) as [Bound, Bound];
	}
	let least = 0;
	let greatest = 0;
	for (let row = 1; row < full.size; row++) {
		if (full.compare(row, full, least, 1) < 0) least = row;
		else if (full.compare(row, full, greatest, -1) > 0) greatest = row;
	}
	return [full.get(least), full.get(greatest)];
}

/** The rows of the least and the greatest of numbers with 64 bits, compared by their halves. */
function wideExtremes(words: Int32Array, isSigned: boolean): [least: number, greatest: number] {
	const flip = isSigned ? 0 : 0x80000000 | 0;
	let least = 0;
	let greatest = 0;
	let leastHigh = words[1]! ^ flip;
	let leastLow = words[0]! >>> 0;
	let greatestHigh = leastHigh;
	let greatestLow = leastLow;
	for (let i = 2; i < words.length; i += 2) {
		const high = words[i + 1]! ^ flip;
		const low = words[i]! >>> 0;
		if (high < leastHigh || (high === leastHigh && low < leastLow)) {
			least = i / 2;
			leastHigh = high;
			leastLow = low;
		} else if (high > greatestHigh || (high === greatestHigh && low > greatestLow)) {
			greatest = i / 2;
			greatestHigh = high;
			greatestLow = low;
		}
	}
	return [least, greatest];
}

function numberExtremes(data: NumberArray): [number, number] {
	let start = 0;
	while (start < data.length && Number.isNaN(data[start]!)) start++;
	if (start === data.length) return [Number.NaN, Number.NaN];
	let least = data[start]!;
	let greatest = least;
	for (let i = start + 1; i < data.length; i++) {
		const value = data[i]!;
		if (value < least) least = value;
		else if (value > greatest) greatest = value;
	}
	return [least, greatest];
}

/** Ranges of the columns that the partition key is made of, for the rows of one part. */
export class MinMaxIndex {
	ranges: Range[] = [];
	/** False for parts that had no rows yet. */
	filled = false;

	/** From the days in the name of a part, `20240101_20240131`. */
	static ofDays(days: string): MinMaxIndex {
		const index = new MinMaxIndex();
		const [first, last] = days.split("_").map((day) => Date.UTC(+day.slice(0, 4), +day.slice(4, 6) - 1, +day.slice(6)) / 86_400_000);
		index.#merge([[first!, last!]]);
		return index;
	}

	/** Takes in more rows. */
	update(columns: readonly Column[]): void {
		this.#merge(columns.map((column) => extremes(column)));
	}

	merge(other: MinMaxIndex): void {
		if (other.filled) this.#merge(other.ranges.map(({ left, right }) => [left, right]));
	}

	#merge(pairs: readonly (readonly [Bound, Bound])[]): void {
		if (!this.filled) this.ranges = pairs.map(([left, right]) => Range.closed(left, right));
		else {
			this.ranges = this.ranges.map((range, i) => {
				const [left, right] = pairs[i]!;
				return Range.closed(boundLess(range.left, left) ? range.left : left, boundLess(range.right, right) ? right : range.right);
			});
		}
		this.filled = true;
	}

	/** The files `minmax_<column>.idx`, by name. */
	write(columns: readonly NameAndType[]): [name: string, bytes: Uint8Array][] {
		return columns.map(({ name, type }, i) => {
			const output = new ByteWriter();
			const { left, right } = this.ranges[i]!;
			writeValue(output, type, isValue(left) ? left : null);
			writeValue(output, type, isValue(right) ? right : null);
			return [fileName(name), output.copy()];
		});
	}

	static read(columns: readonly NameAndType[], read: (file: string) => Uint8Array): MinMaxIndex {
		const index = new MinMaxIndex();
		index.ranges = columns.map(({ name, type }) => {
			const pair = readCells(new ByteReader(read(fileName(name))), type, 2);
			return Range.closed(toBound(pair.get(0)), toBound(pair.get(1)));
		});
		index.filled = true;
		return index;
	}
}

const fileName = (column: string): string => `minmax_${escapeFileName(column)}.idx`;
