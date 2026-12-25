import type { Header } from "../../common/block.ts";
import type { Chunk } from "../chunk.ts";
import { type Next, Operator } from "../operator.ts";

/** Gives chunks that are there already. */
export class ChunksSource extends Operator {
	readonly name: string;
	readonly #chunks: Iterator<Chunk>;

	constructor(name: string, header: Header, chunks: Iterable<Chunk>) {
		super(header);
		this.name = name;
		this.#chunks = chunks[Symbol.iterator]();
	}

	next(): Next {
		const { value, done } = this.#chunks.next();
		return done ? undefined : value;
	}

	override totals(): undefined {
		return undefined;
	}

	override extremes(): undefined {
		return undefined;
	}

	override close(): void {
		this.#chunks.return?.();
	}
}
