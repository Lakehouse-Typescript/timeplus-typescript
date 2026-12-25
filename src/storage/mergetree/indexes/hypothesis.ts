import type { Block } from "../../../common/block.ts";
import type { ByteReader, ByteWriter } from "../../../common/bytes.ts";
import { DbError } from "../../../common/errors.ts";
import type { IndexDescription } from "../../table.ts";
import type { IndexAggregator, SkipIndex } from "./index.ts";

/** True if all rows meet the condition that the index is made of. */
export type HypothesisGranule = boolean;

class HypothesisAggregator implements IndexAggregator {
	readonly #column: string;
	empty = true;
	#met = true;

	constructor(column: string) {
		this.#column = column;
	}

	update(block: Block, start: number, rows: number): void {
		const { column } = block.find(this.#column)!;
		for (let row = start; row < start + rows && this.#met; row++) this.#met = !column.isDefaultAt(row) && !column.isNullAt(row);
		this.empty = false;
	}

	write(output: ByteWriter): void {
		output.u8(this.#met ? 1 : 0);
	}
}

class HypothesisIndex implements SkipIndex<HypothesisGranule> {
	readonly description: IndexDescription;
	readonly formats = [{ extension: ".idx", version: 1 }];

	constructor(description: IndexDescription) {
		this.description = description;
	}

	aggregator(): IndexAggregator {
		return new HypothesisAggregator(this.description.names[0]!);
	}

	read(input: ByteReader): HypothesisGranule {
		return input.u8() !== 0;
	}
}

export const makeHypothesisIndex = (description: IndexDescription): SkipIndex<HypothesisGranule> => new HypothesisIndex(description);

export function validateHypothesisIndex(description: IndexDescription): void {
	if (description.expressions.length !== 1) throw new DbError("LOGICAL_ERROR", "Hypothesis index needs exactly one expression");
}
