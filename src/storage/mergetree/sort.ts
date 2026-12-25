import type { Column } from "../../columns/index.ts";
import { stableOrder } from "../../processors/sort/stable.ts";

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

/** The rows in the order of some columns, equal ones as they were before. Undefined if they are in order already. */
export function sortedRows(columns: readonly Column[], rows: number, directions?: readonly (1 | -1)[]): Int32Array | undefined {
	const order = stableOrder(
		columns.map((column, i) => ({ column, direction: directions?.[i] ?? 1, nullsDirection: 1 })),
		rows,
	);
	return order && new Int32Array(order.buffer);
}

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
