import type { Header } from "../common/block.ts";
import { DbError } from "../common/errors.ts";
import { type Chunk, type ChunkContext, emptyChunk } from "../processors/chunk.ts";
import { type Next, Operator } from "../processors/operator.ts";
import { withoutConstants } from "../processors/operators/union.ts";
import { PipelineModel } from "../processors/pipeline-model.ts";
import { type PlanOutput, PlanStep } from "../processors/plan.ts";
import { ReadFromPreparedSourceStep, UnionStep } from "../processors/steps/index.ts";
import { streamingSourcesOf } from "../processors/streaming-source.ts";

/** What a query over a stream reads first: old rows from the parts, and after them new ones from the log. */

/** Gives nothing but a chunk that says something about the rows before or after it. */
export const markStep = (header: Header, context: ChunkContext, description: string): PlanStep =>
	new ReadFromPreparedSourceStep(header, [emptyChunk(header, context)], { processor: "MarkSource", description });

class DelayOperator extends Operator {
	readonly name = "Delayed";
	#current = 0;

	next(): Next {
		for (let input = this.inputs[this.#current]; input; input = this.inputs[++this.#current]) {
			const chunk = input.next();
			if (chunk instanceof Promise) return this.#later(chunk);
			if (chunk) return withoutConstants(chunk, this.header);
		}
		return undefined;
	}

	async #later(pending: Promise<Chunk | undefined>): Promise<Chunk | undefined> {
		const chunk = await pending;
		if (chunk) return withoutConstants(chunk, this.header);
		this.#current++;
		return this.next();
	}
}

/** Reads its inputs one after the other. */
export class DelayStep extends UnionStep {
	override readonly name: string = "Delay";

	override build(inputs: readonly Operator[]): Operator {
		return new DelayOperator(this.header, inputs);
	}

	override modelPipeline([first, ...others]: readonly PipelineModel[]): PipelineModel {
		let model = first!;
		for (const other of others) {
			const processors = [...model.take(), ...other.take()];
			model = PipelineModel.unite([model, other], this.header);
			for (const processor of processors) model.add(processor);
			model.transform("DelayedPorts", model.streams);
		}
		return model;
	}
}

/** Reads its first input, which ends, and goes on with the second one, which does not. */
export class ConcatStep extends PlanStep {
	readonly name = "Concat";

	constructor(history: PlanStep, live: PlanStep) {
		super([history, live]);
	}

	protected override computeOutput([history, live]: readonly PlanOutput[]): PlanOutput {
		const names = ({ header }: PlanOutput): string => header.map(({ name, type }) => `${name} ${type.name}`).join(", ");
		if (names(history!) !== names(live!)) {
			throw new DbError("LOGICAL_ERROR", `Block structure mismatch in ConcatStep stream: ${names(history!)} and ${names(live!)}`);
		}
		return { header: live!.header, streaming: true };
	}

	build([history, live]: readonly Operator[]): Operator {
		return new StreamingConcat(this.header, history!, live!);
	}

	override modelPipeline([history, live]: readonly PipelineModel[]): PipelineModel {
		const { streams } = live!;
		return PipelineModel.unite([history!, live!], this.header).transform("StreamingConcat", streams);
	}
}

export class StreamingConcat extends Operator {
	readonly name = "StreamingConcat";
	readonly #history: Operator;
	readonly #live: Operator;
	#isLive = false;
	/** The last record whose rows were among the old ones. */
	#sequence = -1;

	constructor(header: Header, history: Operator, live: Operator) {
		super(header, [history, live]);
		this.#history = history;
		this.#live = live;
	}

	next(): Next {
		if (this.#isLive) return this.#live.next();
		const chunk = this.#history.next();
		return chunk instanceof Promise ? chunk.then((later) => this.#take(later)) : this.#take(chunk);
	}

	#leaveHistory(): void {
		this.#isLive = true;
		this.#history.close();
	}

	#take(chunk: Chunk | undefined): Next {
		if (chunk) {
			this.#sequence = Math.max(this.#sequence, chunk.context?.sequence ?? -1);
			return withoutConstants(chunk, this.header);
		}
		this.#leaveHistory();
		if (this.#sequence >= 1) for (const source of streamingSourcesOf(this.#live)) source.restartAt(this.#sequence + 1);
		return this.#live.next();
	}

	override get isInHistory(): boolean {
		return !this.#isLive;
	}

	override skipHistory(): void {
		if (!this.#isLive) this.#leaveHistory();
	}

	override close(): void {
		if (!this.#isLive) this.#history.close();
		this.#live.close();
	}

	override totals(): undefined {
		return undefined;
	}

	override extremes(): undefined {
		return undefined;
	}
}
