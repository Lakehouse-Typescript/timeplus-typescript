import type { Block } from "../../../common/block.ts";
import type { ByteReader, ByteWriter } from "../../../common/bytes.ts";
import type { ActionsDag } from "../../../interpreter/actions.ts";
import type { QueryContext } from "../../../interpreter/context.ts";
import { isNullable } from "../../../types/index.ts";
import type { IndexDescription } from "../../table.ts";
import { type Bound, isValue, Range, toBound } from "../fields.ts";
import { CAN_BE_TRUE, IndexSets } from "../filter-tree.ts";
import { KeyCondition } from "../key-condition.ts";
import { MinMaxIndex as Extremes } from "../minmax.ts";
import { readCells, writeValue } from "../values.ts";
import type { IndexAggregator, IndexCondition, SkipIndex } from "./index.ts";

/** The range of the values of each expression. */
export type MinMaxGranule = readonly Range[];

class MinMaxAggregator implements IndexAggregator {
	readonly #description: IndexDescription;
	readonly #extremes = new Extremes();

	constructor(description: IndexDescription) {
		this.#description = description;
	}

	get empty(): boolean {
		return !this.#extremes.filled;
	}

	update(block: Block, start: number, rows: number): void {
		this.#extremes.update(this.#description.names.map((name) => block.find(name)!.column.slice(start, start + rows)));
	}

	write(output: ByteWriter): void {
		const write = (bound: Bound, i: number): void => writeValue(output, this.#description.types[i]!, isValue(bound) ? bound : null);
		this.#extremes.ranges.forEach(({ left, right }, i) => {
			write(left, i);
			write(right, i);
		});
	}
}

/** A condition over the ranges of some expressions, by the rules of {@link KeyCondition}. */
export function rangeCondition(description: IndexDescription, filter: ActionsDag, context: QueryContext): Promise<KeyCondition> {
	return KeyCondition.make(filter, description.names, description.actions, new IndexSets(context), context);
}

class MinMaxIndex implements SkipIndex<MinMaxGranule> {
	readonly description: IndexDescription;
	readonly formats = [
		{ extension: ".idx", version: 1 },
		{ extension: ".idx2", version: 2 },
	];

	constructor(description: IndexDescription) {
		this.description = description;
	}

	aggregator(): IndexAggregator {
		return new MinMaxAggregator(this.description);
	}

	read(input: ByteReader, version: number): MinMaxGranule {
		return this.description.types.map((type) => {
			// The old format has one mark for null in front of both values.
			if (version === 1 && isNullable(type) && input.u8() !== 0) return Range.point(null);
			const pair = readCells(input, type, 2);
			return Range.closed(toBound(pair.get(0)), toBound(pair.get(1)));
		});
	}

	async condition(filter: ActionsDag, context: QueryContext): Promise<IndexCondition<MinMaxGranule>> {
		const condition = await rangeCondition(this.description, filter, context);
		return {
			useless: condition.isUseless,
			check: (granules) => granules.map((ranges) => (condition.checkRanges(ranges) & CAN_BE_TRUE) !== 0),
		};
	}
}

export const makeMinMaxIndex = (description: IndexDescription): SkipIndex<MinMaxGranule> => new MinMaxIndex(description);
