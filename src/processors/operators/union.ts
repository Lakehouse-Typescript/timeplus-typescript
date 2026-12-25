import type { Header } from "../../common/block.ts";
import type { Chunk } from "../chunk.ts";
import { type Next, Operator } from "../operator.ts";
import { extremesOfAll } from "./extremes.ts";

/** Columns that are constant in one input only become plain ones. */
export function withoutConstants(chunk: Chunk, header: Header): Chunk {
	if (!chunk.columns.some((column, i) => column.isConst && !header[i]!.constant)) return chunk;
	return chunk.with(chunk.columns.map((column, i) => (header[i]!.constant ? column : column.full())));
}

/** The rows of all inputs, which take turns. */
export class UnionOperator extends Operator {
	readonly name = "Union";
	/** Inputs that have more to give, the next one first. */
	readonly #waiting: Operator[];
	#isFirst = true;
	/** The input that the last chunk came from. */
	last: Operator | undefined;

	constructor(header: Header, inputs: readonly Operator[]) {
		super(header, inputs);
		this.#waiting = [...inputs];
	}

	next(): Next {
		for (let input = this.#waiting[0]; input; input = this.#waiting[0]) {
			const chunk = input.next();
			if (chunk instanceof Promise) return this.#later(chunk);
			const given = this.#take(chunk);
			if (given) return given;
		}
		return undefined;
	}

	async #later(first: Promise<Chunk | undefined>): Promise<Chunk | undefined> {
		return this.#take(await first) ?? this.next();
	}

	/** Inputs take turns, as with a single thread of Proton. Only at the start the first one comes twice in a row. */
	#take(chunk: Chunk | undefined): Chunk | undefined {
		if (chunk) this.last = this.#waiting[0];
		if (this.#isFirst && chunk) this.#isFirst = false;
		else {
			const input = this.#waiting.shift()!;
			if (chunk) this.#waiting.push(input);
			this.#isFirst = false;
		}
		return chunk && withoutConstants(chunk, this.header);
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
		return extremesOfAll(this.inputs);
	}
}
