import type { ByteReader, ByteWriter } from "../../common/bytes.ts";
import type { Chunk } from "../chunk.ts";
import type { Operator } from "../operator.ts";
import { StatefulTransform } from "../stateful-transform.ts";
import { KeyFinder } from "./distinct.ts";

/** `LIMIT … BY`: lets some rows with each key pass. */
export class LimitByTransform extends StatefulTransform {
	readonly name = "LimitByTransform";
	readonly #offset: number;
	readonly #end: number;
	readonly #finder: KeyFinder;
	readonly #streaming: boolean;
	/** Rows so far with each key. */
	#counts = new Float64Array(256);

	constructor(input: Operator, length: number, offset: number, columns: readonly string[], streaming = false) {
		super(input.header, input);
		this.#offset = offset;
		this.#end = offset + length;
		this.#finder = new KeyFinder(input.header, columns);
		this.heldBytes = () => this.#finder.byteSize;
		this.#streaming = streaming;
		if (streaming) this.#finder.keepKeys();
	}

	override get hasState(): boolean {
		return this.#streaming;
	}

	protected save(output: ByteWriter): void {
		this.#finder.save(output);
		for (let group = 0; group < (this.#finder.size || 1); group++) output.varUInt(this.#counts[group]!);
	}

	protected load(input: ByteReader): void {
		this.#finder.load(input);
		const count = this.#finder.size || 1;
		if (count > this.#counts.length) this.#counts = new Float64Array(count * 2);
		for (let group = 0; group < count; group++) this.#counts[group] = input.varUInt();
	}

	protected compute(chunk: Chunk): Chunk | undefined {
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
