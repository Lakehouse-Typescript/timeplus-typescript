import type { Column } from "../../columns/index.ts";
import { ColumnLowCardinality, ColumnNullable } from "../../columns/index.ts";
import type { Block } from "../../common/block.ts";
import { distinctTable } from "../../processors/hash-table/choose.ts";
import { rowComparer } from "./sort.ts";

/** How many different values some rows have. */
function countDistinct(column: Column, rows: Int32Array): number {
	if (rows.length <= 1) return rows.length;
	let picked = column.gather(rows);
	let nulls = 0;
	if (picked instanceof ColumnNullable) {
		const mask = picked.nulls.map((flag) => (flag ? 0 : 1));
		const count = mask.reduce((total, flag) => total + flag, 0);
		nulls = count < picked.size ? 1 : 0;
		picked = picked.nested.filter(mask, count);
	}
	if (picked instanceof ColumnLowCardinality) return new Set(picked.indexes).size;
	return distinctTable([picked]).insert([picked], picked.size, new Uint32Array(picked.size)) + nulls;
}

/**
 * Sorts rows with the same key by all other columns, those with the fewest different values first, so that they can be compressed better.
 * `order` is that of the key, if the rows have to be sorted for it.
 */
export function optimizeRowOrder(block: Block, keys: readonly Column[], order: Int32Array | undefined): Int32Array {
	const result = order ?? Int32Array.from({ length: block.rows }, (_, row) => row);
	const compare = rowComparer(keys);
	const isKey = new Set(keys);
	const others = block.columns.map(({ column }) => column.full()).filter((_, i) => !isKey.has(block.columns[i]!.column));
	for (let start = 0; start < block.rows; ) {
		let end = start + 1;
		while (end < block.rows && compare(result[start]!, result[end]!) === 0) end++;
		if (end - start > 1) {
			const rows = result.subarray(start, end);
			const counted = others.map((column) => ({ column, count: countDistinct(column, rows) })).sort((a, b) => a.count - b.count);
			const byOthers = rowComparer(counted.map(({ column }) => column));
			const places = new Map(Array.from(rows, (row, place) => [row, place]));
			rows.sort((a, b) => byOthers(a, b) || places.get(a)! - places.get(b)!);
		}
		start = end;
	}
	return result;
}
