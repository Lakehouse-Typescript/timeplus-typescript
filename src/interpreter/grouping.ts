import { type ColumnConst, ColumnVector } from "../columns/index.ts";
import type { FunctionDefinition } from "../functions/function.ts";
import { types } from "../types/index.ts";

/** What `grouping(…)` has to know about the `GROUP BY` of its query. */
export interface GroupingInfo {
	readonly kind: "ordinary" | "rollup" | "cube" | "grouping_sets";
	readonly keys: readonly string[];
	/** Positions of the keys of each of `GROUPING SETS`. */
	readonly sets: readonly (readonly number[])[];
}

/** Tells whether a key belongs to the grouping set with a number. */
function membership({ kind, keys, sets }: GroupingInfo): (set: number, key: number) => boolean {
	const count = keys.length;
	switch (kind) {
		case "rollup":
			return (set, key) => key < count - set;
		case "cube":
			return (set, key) => (((1 << count) - 1 - set) & (1 << (count - key - 1))) !== 0;
		default:
			return (set, key) => sets[set]!.includes(key);
	}
}

/** `grouping(a, b)`: a bit for each argument that says whether the row is grouped by it. `args` are positions of keys. */
export function groupingFunction(info: GroupingInfo, args: readonly number[], standard: boolean): FunctionDefinition {
	const name = { ordinary: "ordinary", rollup: "for_rollup", cube: "for_cube", grouping_sets: "for_grouping_sets" }[info.kind];
	const common = { name: `grouping_${name}`, ownNulls: true, foldable: false, returnType: () => types.uint64 } as const;
	const column = (numbers: ArrayLike<number>, rows: number): ColumnVector => {
		const result = new BigUint64Array(rows);
		for (let row = 0; row < rows; row++) result[row] = BigInt(numbers[row]!);
		return new ColumnVector("u64", result);
	};
	if (info.kind === "ordinary") {
		const value = standard ? 0 : 2 ** args.length - 1;
		return { ...common, execute: (_args, _type, rows) => column(new Float64Array(rows).fill(value), rows) };
	}
	const isKey = membership(info);
	return {
		...common,
		execute([sets], _type, rows) {
			const numbers = sets!.column.isConst ? (sets!.column as ColumnConst).full() : sets!.column;
			const values = new Float64Array(rows);
			for (let row = 0; row < rows; row++) {
				const set = Number(numbers.get(row));
				let value = 0;
				for (const arg of args) value = value * 2 + (isKey(set, arg) === standard ? 0 : 1);
				values[row] = value;
			}
			return column(values, rows);
		},
	};
}
