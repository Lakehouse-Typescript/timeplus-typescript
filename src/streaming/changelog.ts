import type { ColumnVector } from "../columns/index.ts";
import type { Header } from "../common/block.ts";
import { deltaColumn } from "../interpreter/rewrite/walk.ts";
import { Chunk } from "../processors/chunk.ts";
import { type Next, Operator } from "../processors/operator.ts";
import type { PipelineModel } from "../processors/pipeline-model.ts";
import type { PlanOutput, PlanStep } from "../processors/plan.ts";
import { TransformStep } from "../processors/steps/step.ts";

/** Reads a changelog as it was written, in chunks whose rows are all new or all taken back. */
export class ChangelogStep extends TransformStep {
	readonly name = "ChangelogStep";
	readonly #header: Header;

	constructor(input: PlanStep, header: Header) {
		super(input);
		this.#header = header;
	}

	get traits() {
		return { distinct: true, sorting: false, singleStream: false, streams: true, rows: false };
	}

	protected override computeOutput([input]: readonly PlanOutput[]): PlanOutput {
		return this.derive(input!, this.#header);
	}

	build([input]: readonly Operator[]): Operator {
		return new ChangelogTransform(this.header, input!);
	}

	override modelPipeline([input]: readonly PipelineModel[]): PipelineModel {
		return input!.simple("ChangelogTransform", this.header);
	}
}

export class ChangelogTransform extends Operator {
	readonly name = "ChangelogTransform";
	readonly #delta: number;
	readonly #positions: readonly number[];
	/** Pieces of the last chunk, the next one last. */
	#pieces: Chunk[] = [];

	constructor(header: Header, input: Operator) {
		super(header, [input]);
		const positionOf = (name: string): number => input.header.findIndex((column) => column.name === name);
		this.#delta = positionOf(deltaColumn);
		this.#positions = header.map(({ name }) => positionOf(name));
	}

	next(): Next {
		const piece = this.#pieces.pop();
		if (piece) return piece;
		const chunk = this.inputs[0]!.next();
		return chunk instanceof Promise ? chunk.then((later) => this.#split(later)) : this.#split(chunk);
	}

	#split(chunk: Chunk | undefined): Chunk | undefined {
		if (!chunk) return undefined;
		const { rows, columns, context } = chunk;
		const all = chunk.with(this.#positions.map((position) => columns[position]!));
		if (rows < 2) return all;
		const deltas = (columns[this.#delta]!.full() as ColumnVector).data;
		const pieces: Chunk[] = [];
		const { input } = context ?? {};
		const isFollowed = { consecutive: true, avoidWatermark: true, ...(input !== undefined && { input }) };
		let start = 0;
		for (let row = 1; row < rows; row++) {
			if (deltas[row] === deltas[start]) continue;
			pieces.push(new Chunk(all.slice(start, row).columns, row - start, isFollowed));
			start = row;
		}
		pieces.push(all.slice(start, rows));
		this.#pieces = pieces.reverse();
		return this.#pieces.pop();
	}
}
