import type { Header } from "../../common/block.ts";
import type { Chunk } from "../chunk.ts";
import { type Operator, Transform } from "../operator.ts";

/** Passes on some of the columns; of several with the same name the first. */
export class ColumnsTransform extends Transform {
	readonly name = "ColumnsTransform";
	readonly #positions: readonly number[];

	constructor(input: Operator, header: Header) {
		super(header, input);
		this.#positions = header.map(({ name }) => input.header.findIndex((column) => column.name === name));
	}

	protected transform(chunk: Chunk): Chunk {
		return chunk.with(this.#positions.map((position) => chunk.columns[position]!));
	}

	override totals(): Chunk | undefined {
		const totals = this.input.totals();
		return totals && this.transform(totals);
	}

	override extremes(): Chunk | undefined {
		const extremes = this.input.extremes();
		return extremes && this.transform(extremes);
	}
}
