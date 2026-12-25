import type { Header } from "../../common/block.ts";
import type { Chunk } from "../chunk.ts";
import { NO_GROUP } from "../hash-table/key-table.ts";
import { GeneratorOperator, type Operator } from "../operator.ts";
import { KeyFinder } from "./distinct.ts";
import { extremesOfAll } from "./extremes.ts";

export type SetOperation = "intersect" | "except";

/** Gives the rows of the first input that are in the second one too, or those that are not. */
export class IntersectOrExceptOperator extends GeneratorOperator {
	readonly name = "IntersectOrExcept";
	readonly #operation: SetOperation;

	constructor(header: Header, inputs: readonly Operator[], operation: SetOperation) {
		super(header, inputs);
		this.#operation = operation;
	}

	/** The totals of the first input that has some, even if it is the one whose rows are only looked up. */
	override totals(): Chunk | undefined {
		for (const input of this.inputs) {
			const totals = input.totals();
			if (totals) return totals;
		}
		return undefined;
	}

	/** The extremes of both inputs, even if their rows are not in the result. Those of the second one are there first. */
	override extremes(): Chunk | undefined {
		return extremesOfAll([...this.inputs].reverse());
	}

	protected async *run(): AsyncGenerator<Chunk, void> {
		const [first, second] = this.inputs as [Operator, Operator];
		const finder = new KeyFinder(this.header, undefined, true);
		for await (const { columns, rows } of this.chunks(second)) if (rows > 0) finder.insert(columns, rows);
		const wanted = this.#operation === "intersect";
		for await (const chunk of this.chunks(first)) {
			const { columns, rows } = chunk;
			if (rows === 0) continue;
			const groups = finder.find(columns, rows);
			const kept = new Uint32Array(rows);
			let count = 0;
			for (let row = 0; row < rows; row++) if ((groups[row] !== NO_GROUP) === wanted) kept[count++] = row;
			if (count === 0) continue;
			const picked = kept.subarray(0, count);
			yield count === rows
				? chunk
				: chunk.with(
						columns.map((column) => column.gather(picked)),
						count,
					);
		}
	}
}
