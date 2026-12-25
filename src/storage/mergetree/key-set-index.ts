import type { Column, Value } from "../../columns/index.ts";
import { compareBounds, isValue, NEGATIVE, POSITIVE, type Range } from "./fields.ts";
import { ANYTHING, CAN_BE_FALSE, CAN_BE_TRUE, type Outcome, outcome } from "./filter-tree.ts";
import { applyChain, type FunctionStep } from "./function-chain.ts";
import { lowerBound, sortedRows } from "./sort.ts";

/** Says which column of a key has the values of one column of a set, and through which functions. */
export interface KeyPosition {
	readonly key: number;
	/** Which element of the tuples on the left of `IN`. */
	readonly element: number;
	readonly steps: readonly FunctionStep[];
}

type Point = readonly { readonly bound: typeof NEGATIVE | typeof POSITIVE | undefined; readonly column: Column }[];

/** The values of a set in the order of the key, to see whether some of them are in a range. */
export class KeySetIndex {
	readonly positions: readonly KeyPosition[];
	readonly size: number;
	readonly #columns: readonly Column[];
	readonly #hasAll: boolean;

	/** `elements` are the columns of the set, turned into the types of the columns of the key. */
	constructor(elements: readonly Column[], positions: readonly KeyPosition[]) {
		this.#hasAll = elements.length === positions.length;
		this.positions = [...positions]
			.sort((a, b) => a.key - b.key || a.element - b.element)
			.filter((position, i, all) => i === 0 || position.key !== all[i - 1]!.key);
		const columns = this.positions.map(({ element }) => elements[element]!);
		this.size = columns[0]!.size;
		const order = sortedRows(columns, this.size);
		this.#columns = order ? columns.map((column) => column.gather(order)) : columns;
	}

	/** All values of one column of the key, in order. */
	*values(position: number): Generator<Value> {
		const column = this.#columns[position]!;
		for (let row = 0; row < this.size; row++) yield column.get(row);
	}

	get hasSteps(): boolean {
		return this.positions.some(({ steps }) => steps.length > 0);
	}

	#compare(row: number, point: Point): number {
		for (let i = 0; i < point.length; i++) {
			const { bound, column } = point[i]!;
			const mine = this.#columns[i]!;
			let order: number;
			if (bound === NEGATIVE) order = 1;
			else if (bound === POSITIVE) order = mine.isNullAt(row) ? 0 : -1;
			else order = mine.compare(row, column, 0, 1);
			if (order !== 0) return order;
		}
		return 0;
	}

	/** Whether rows in the range can have values of the set, and whether they can have others. */
	check(ranges: readonly Range[], singlePoint: boolean): Outcome {
		const mapped: Range[] = [];
		for (const { key, steps } of this.positions) {
			const range = applyChain(ranges[key]!, steps, singlePoint);
			if (!range) return ANYTHING;
			mapped.push(range);
		}
		const point = (side: "left" | "right"): Point =>
			mapped.map((range, i) => {
				const bound = range[side];
				const like = this.#columns[i]!;
				if (!isValue(bound)) return { bound, column: like };
				const builder = like.builder(1);
				builder.append(bound);
				return { bound: undefined, column: builder.finish() };
			});
		const left = point("left");
		const right = point("right");
		const leftIncluded = mapped.every((range) => range.leftIncluded);
		const rightIncluded = mapped.every((range) => range.rightIncluded);
		const equals = (row: number, other: Point): boolean => row < this.size && this.#compare(row, other) === 0;
		const lower = lowerBound(this.size, (row) => this.#compare(row, left) < 0);
		const upper = lowerBound(this.size, (row) => this.#compare(row, right) < 0);

		// With just one value in the range it is known for sure whether the set has it.
		if (this.#hasAll && mapped.every((range) => compareBounds(range.left, range.right) === 0)) {
			return leftIncluded && rightIncluded && equals(lower, left) ? CAN_BE_TRUE : CAN_BE_FALSE;
		}
		if (lower + 1 < upper) return ANYTHING;
		if (lower + 1 === upper && (leftIncluded || !equals(lower, left))) return ANYTHING;
		return outcome(rightIncluded && equals(upper, right), true);
	}
}
