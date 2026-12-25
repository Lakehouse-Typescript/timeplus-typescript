import { type Column, ColumnLowCardinality, ColumnNullable, ColumnVector } from "../../columns/index.ts";
import type { Header } from "../../common/block.ts";
import { removeLowCardinality, types } from "../../types/index.ts";
import type { SortDescription } from "../descriptions.ts";
import type { RowOrder } from "../external/sorted-runs.ts";
import type { SortKey } from "../sort/compare.ts";
import { SortKeys } from "../sort/merge-runs.ts";
import { sortPermutation } from "../sort/permutation.ts";
import { type Compare, comparison } from "./compare.ts";
import { plainBytes } from "./counted-size.ts";
import { positionOf } from "./join.ts";
import { failedRows } from "./keys.ts";

/** Compares keys of two sides. A null is greater than everything else and the same as another null only where `nullsMatch` says so. */
export function compareSides(left: readonly Column[], right: readonly Column[], nullsMatch: readonly boolean[]): Compare {
	const parts = left.map((leftKey, i) => {
		const rightKey = right[i]!;
		const [leftNulls, leftValues] = leftKey instanceof ColumnNullable ? [leftKey.nulls, leftKey.nested] : [undefined, leftKey];
		const [rightNulls, rightValues] = rightKey instanceof ColumnNullable ? [rightKey.nulls, rightKey.nested] : [undefined, rightKey];
		const compare = comparison(leftValues, rightValues);
		if (!leftNulls && !rightNulls) return compare;
		return (a: number, b: number): number => {
			if (leftNulls?.[a]) return nullsMatch[i] && rightNulls?.[b] ? 0 : 1;
			return rightNulls?.[b] ? -1 : compare(a, b);
		};
	});
	if (parts.length === 1) return parts[0]!;
	return (a, b) => {
		for (const part of parts) {
			const result = part(a, b);
			if (result !== 0) return result;
		}
		return 0;
	};
}

/** Tells whether two rows of one side have the same keys. */
export function sameKeys(keys: readonly Column[]): (a: number, b: number) => boolean {
	const parts = keys.map((key) => {
		const [nulls, values] = key instanceof ColumnNullable ? [key.nulls, key.nested] : [undefined, key];
		const compare = comparison(values, values);
		if (!nulls) return (a: number, b: number): boolean => compare(a, b) === 0;
		return (a: number, b: number): boolean => (nulls[a] || nulls[b] ? nulls[a] === nulls[b] : compare(a, b) === 0);
	});
	return (a, b) => parts.every((part) => part(a, b));
}

/** Finds the keys of a side in its columns. A condition of `ON` counts as a first key that is null where it does not hold. */
export class SideKeys implements RowOrder {
	readonly #positions: readonly number[];
	readonly #condition: number;
	readonly #sorting: SortKeys;

	constructor(header: Header, keys: readonly string[], condition: string | undefined, hasCondition: boolean) {
		this.#positions = keys.map((name) => positionOf(header, name));
		this.#condition = condition ? positionOf(header, condition) : hasCondition ? header.length : -1;
		const own = keys.map((_, i) => ({ name: String(i), type: removeLowCardinality(header[this.#positions[i]!]!.type) }));
		const all = this.#condition < 0 ? own : [{ name: "", type: types.uint8 }, ...own];
		// A column that is a key twice counts once in the order.
		const again = new Set(this.#positions.flatMap((position, i) => (this.#positions.indexOf(position) < i ? [String(i)] : [])));
		const order: SortDescription = all
			.filter(({ name }) => !again.has(name))
			.map(({ name }) => ({ name, direction: 1, nullsDirection: 1 }));
		this.#sorting = new SortKeys(order, all);
	}

	/** The keys of all rows, without dictionaries. */
	take(columns: readonly Column[], rows: number): Column[] {
		const keys = this.#positions.map((position) => {
			const full = columns[position]!.full();
			return full instanceof ColumnLowCardinality ? full.decode() : full;
		});
		if (this.#condition < 0) return keys;
		const failed = failedRows(columns[this.#condition], rows) ?? new Uint8Array(rows);
		return [new ColumnNullable(new ColumnVector("u8", new Uint8Array(rows).fill(1)), failed), ...keys];
	}

	/** The bytes that Proton counts for a block whose keys were taken: they have no dictionaries there, and there is one more for a condition. */
	byteSize(columns: readonly Column[], keys: readonly Column[], rows: number): number {
		const hasCondition = this.#condition >= 0;
		const own = hasCondition ? keys.slice(1) : keys;
		return columns.reduce((sum, column, i) => sum + plainBytes(own[this.#positions.indexOf(i)] ?? column), hasCondition ? 2 * rows : 0);
	}

	get unordered(): boolean {
		return this.#sorting.unordered;
	}

	of(columns: readonly Column[]): SortKey[] {
		return this.#sorting.of(this.take(columns, columns[0]!.size));
	}

	sort(keys: readonly Column[], rows: number): Uint32Array {
		return sortPermutation(this.#sorting.of(keys), rows) ?? Uint32Array.from({ length: rows }, (_, row) => row);
	}
}
