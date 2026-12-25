import { type Column, type ColumnVector, ColumnWide } from "../../columns/index.ts";

/** Numbers up to here can be added to without losing anything. */
const EXACT = 2 ** 52;

/**
 * The values of a column as things that can be compared. Integers of 64 bits are plain numbers as long as they are small enough, which
 * times nearly always are; comparisons of numbers with bigints are exact.
 */
export function orderValues(column: Column): ArrayLike<number | bigint> {
	if (column instanceof ColumnWide) return Array.from({ length: column.size }, (_, row) => column.get(row));
	const { kind, data } = column as ColumnVector;
	if (kind !== "i64" && kind !== "u64") return data as Float64Array;
	const { words } = column as ColumnVector;
	const values = new Float64Array(data.length);
	for (let row = 0; row < values.length; row++) {
		const high = words[2 * row + 1]!;
		const value = (kind === "i64" ? high : high >>> 0) * 4294967296 + (words[2 * row]! >>> 0);
		if (value > EXACT || value < -EXACT) return Array.from(data as BigInt64Array, exact);
		values[row] = value;
	}
	return values;
}

function exact(value: bigint): number | bigint {
	return value > EXACT || value < -EXACT ? value : Number(value);
}

export function plus(value: number | bigint, change: number): number | bigint {
	return typeof value === "number" ? value + change : exact(value + BigInt(change));
}

/** The start of the bucket that a value is in, if each has `size` values. */
export function bucketOf(value: number | bigint, size: number): number | bigint {
	if (typeof value === "number") return Math.floor(value / size) * size;
	const rest = value % BigInt(size);
	return exact(value - (rest < 0n ? rest + BigInt(size) : rest));
}

/** The first place whose value is not less. */
export function lowerBound(values: ArrayLike<number | bigint>, value: number | bigint): number {
	let low = 0;
	let high = values.length;
	while (low < high) {
		const middle = (low + high) >>> 1;
		if (values[middle]! < value) low = middle + 1;
		else high = middle;
	}
	return low;
}

/** The first place whose value is greater. Fast if that is the end. */
export function upperBound(values: ArrayLike<number | bigint>, value: number | bigint): number {
	let low = 0;
	let high = values.length;
	if (high > 0 && values[high - 1]! <= value) return high;
	while (low < high) {
		const middle = (low + high) >>> 1;
		if (value < values[middle]!) high = middle;
		else low = middle + 1;
	}
	return low;
}

/** Numbers of rows with values that grow. */
export class SortedRows {
	readonly values: (number | bigint)[] = [];
	readonly rows: number[] = [];

	get length(): number {
		return this.rows.length;
	}

	push(value: number | bigint, row: number): void {
		this.values.push(value);
		this.rows.push(row);
	}

	insert(place: number, value: number | bigint, row: number): void {
		if (place === this.rows.length) {
			this.push(value, row);
			return;
		}
		this.values.splice(place, 0, value);
		this.rows.splice(place, 0, row);
	}

	/** Takes the first one away. */
	shift(): void {
		this.values.shift();
		this.rows.shift();
	}
}
