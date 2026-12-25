import type { Chunk } from "../chunk.ts";
import { type Operator, Transform } from "../operator.ts";
import { KeyFinder } from "./distinct.ts";

/** `LIMIT … BY`: lets some rows with each key pass. */
export class LimitByTransform extends Transform {
	readonly name = "LimitByTransform";
	readonly #offset: number;
	readonly #end: number;
	readonly #finder: KeyFinder;
	/** Rows so far with each key. */
	#counts = new Float64Array(256);

	constructor(input: Operator, length: number, offset: number, columns: readonly string[]) {
		super(input.header, input);
		this.#offset = offset;
		this.#end = offset + length;
		this.#finder = new KeyFinder(input.header, columns);
	}

	protected transform(chunk: Chunk): Chunk | undefined {
		const { columns, rows } = chunk;
		if (rows === 0) return chunk.context && chunk;
		const finder = this.#finder;
		const groups = finder.empty ? undefined : finder.groups(columns, rows);
		if (finder.size > this.#counts.length) {
			const counts = new Float64Array(finder.size * 2);
			counts.set(this.#counts);
			this.#counts = counts;
		}
		const kept = new Uint32Array(rows);
		let count = 0;
		for (let row = 0; row < rows; row++) {
			const before = this.#counts[groups ? groups[row]! : 0]!++;
			if (before >= this.#offset && before < this.#end) kept[count++] = row;
		}
		if (count === rows) return chunk;
		if (count === 0) return chunk.context && chunk.slice(0, 0);
		const picked = kept.subarray(0, count);
		return chunk.with(
			columns.map((column) => column.gather(picked)),
			count,
		);
	}
}
