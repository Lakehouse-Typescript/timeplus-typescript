import type { Column } from "../../columns/index.ts";
import type { Chunk } from "../chunk.ts";
import { type Next, Operator, Transform } from "../operator.ts";
import type { SetTarget } from "../sets.ts";

/** Puts all rows into a set. Gives no rows. */
export class CreatingSetTransform extends Transform {
	override readonly isNamedInErrors = true;
	readonly name = "CreatingSetsTransform";
	readonly #target: SetTarget;

	constructor(input: Operator, target: SetTarget) {
		super([], input);
		this.#target = target;
		this.heldBytes = () => target.heldBytes ?? 0;
	}

	protected transform(chunk: Chunk): undefined {
		if (!this.#target.insert(chunk.columns, chunk.rows)) {
			this.stop();
			this.#target.finish();
		}
		return undefined;
	}

	protected override finish(): undefined {
		this.#target.finish();
		return undefined;
	}
}

/** Passes on the rows that other servers would get, as long as `count` allows more of them. */
export class TransferTransform extends Transform {
	override readonly isNamedInErrors = true;
	readonly name = "CreatingSetsTransform";
	readonly #count: (columns: readonly Column[], rows: number) => boolean;

	constructor(input: Operator, count: (columns: readonly Column[], rows: number) => boolean) {
		super(input.header, input);
		this.#count = count;
	}

	protected transform(chunk: Chunk): Chunk {
		if (!this.#count(chunk.columns, chunk.rows)) this.stop();
		return chunk;
	}
}

/** Runs some inputs to their end and then gives the rows of the main one. */
export class CreatingSetsOperator extends Operator {
	readonly name = "DelayedPorts";
	readonly #main: Operator;
	readonly #first: Operator[];

	constructor(main: Operator, first: readonly Operator[]) {
		super(main.header, [main, ...first]);
		this.#main = main;
		this.#first = [...first];
	}

	next(): Next {
		while (this.#first.length > 0) {
			const chunk = this.#first[0]!.next();
			if (chunk instanceof Promise) return this.#later(chunk);
			if (!chunk) this.#first.shift();
		}
		return this.#main.next();
	}

	async #later(waiting: Promise<Chunk | undefined>): Promise<Chunk | undefined> {
		if (!(await waiting)) this.#first.shift();
		return this.next();
	}
}
