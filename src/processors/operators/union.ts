import type { Header } from "../../common/block.ts";
import type { Chunk } from "../chunk.ts";
import { type Next, Operator } from "../operator.ts";
import { Extremes } from "./extremes.ts";

/** Columns that are constant in one input only become plain ones. */
export function withoutConstants(chunk: Chunk, header: Header): Chunk {
	if (!chunk.columns.some((column, i) => column.isConst && !header[i]!.constant)) return chunk;
	return chunk.with(chunk.columns.map((column, i) => (header[i]!.constant ? column : column.full())));
}

/** The rows of all inputs, one input after the other. */
export class UnionOperator extends Operator {
	readonly name = "Union";
	#current = 0;

	constructor(header: Header, inputs: readonly Operator[]) {
		super(header, inputs);
	}

	next(): Next {
		while (this.#current < this.inputs.length) {
			const chunk = this.inputs[this.#current]!.next();
			if (chunk instanceof Promise) return this.#later(chunk);
			if (chunk) return withoutConstants(chunk, this.header);
			this.#current++;
		}
		return undefined;
	}

	async #later(first: Promise<Chunk | undefined>): Promise<Chunk | undefined> {
		const chunk = await first;
		if (chunk) return withoutConstants(chunk, this.header);
		this.#current++;
		return this.next();
	}

	/** The first totals that there are. */
	override totals(): Chunk | undefined {
		for (const input of this.inputs) {
			const totals = input.totals();
			if (totals) return totals;
		}
		return undefined;
	}

	/** The extremes of all extremes. */
	override extremes(): Chunk | undefined {
		const found = this.inputs.map((input) => input.extremes()).filter((chunk): chunk is Chunk => chunk !== undefined);
		if (found.length < 2) return found[0];
		const extremes = new Extremes();
		for (const chunk of found) extremes.add(chunk.columns);
		return extremes.chunk();
	}
}
