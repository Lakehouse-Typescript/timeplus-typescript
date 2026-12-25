import { type Column, ColumnConst, ColumnVector } from "../../columns/index.ts";

/** Compares rows of columns that belong together. Null and nan come last in ascending order. */
export function rowComparer(columns: readonly Column[], directions?: readonly (1 | -1)[]): (a: number, b: number) => number {
	const full = columns.map((column) => column.full());
	return (a, b) => {
		for (let i = 0; i < full.length; i++) {
			const column = full[i]!;
			const order = column.compare(a, column, b, 1);
			if (order !== 0) return directions?.[i] === -1 ? -order : order;
		}
		return 0;
	};
}

function isSorted(rows: number, compare: (a: number, b: number) => number): boolean {
	for (let row = 1; row < rows; row++) if (compare(row - 1, row) > 0) return false;
	return true;
}

/** Numbers whose order is that of the rows, for columns of small numbers without nan. */
function sortKeys(column: Column): Float64Array | undefined {
	if (!(column instanceof ColumnVector) || column.kind === "u64" || column.kind === "i64") return undefined;
	const keys = Float64Array.from(column.data as Exclude<typeof column.data, BigInt64Array | BigUint64Array>);
	return (column.kind === "f32" || column.kind === "f64") && keys.some(Number.isNaN) ? undefined : keys;
}

/** The rows in the order of some columns, equal ones as they were before. Undefined if they are in order already. */
export function sortedRows(columns: readonly Column[], rows: number, directions?: readonly (1 | -1)[]): Int32Array | undefined {
	const useful = columns.map((column, i) => ({ column, direction: directions?.[i] ?? 1 })).filter(({ column }) => !isSame(column));
	if (useful.length === 0) return undefined;
	const compare = rowComparer(
		useful.map(({ column }) => column),
		useful.map(({ direction }) => direction),
	);
	if (isSorted(rows, compare)) return undefined;
	const order = new Int32Array(rows);
	for (let row = 0; row < rows; row++) order[row] = row;
	const keys = sortKeys(useful[0]!.column.full());
	if (!keys) return order.sort((a, b) => compare(a, b) || a - b);
	const { direction } = useful[0]!;
	const single = useful.length === 1;
	return order.sort((a, b) => direction * (keys[a]! - keys[b]!) || (single ? 0 : compare(a, b)) || a - b);
}

const isSame = (column: Column): boolean => column instanceof ColumnConst;

/** First of `rows` sorted rows for which `isBefore` is false. */
export function lowerBound(rows: number, isBefore: (row: number) => boolean): number {
	let low = 0;
	let high = rows;
	while (low < high) {
		const middle = (low + high) >>> 1;
		if (isBefore(middle)) low = middle + 1;
		else high = middle;
	}
	return low;
}
