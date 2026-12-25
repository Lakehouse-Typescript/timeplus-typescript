import type { Column, ColumnVector } from "../columns/index.ts";
import type { Header } from "../common/block.ts";
import { type ActionsDag, CompiledActions } from "../interpreter/actions.ts";
import type { Chunk } from "../processors/chunk.ts";
import { type Operator, Transform } from "../processors/operator.ts";
import type { PipelineModel } from "../processors/pipeline-model.ts";
import type { PlanOutput, PlanStep } from "../processors/plan.ts";
import { TransformStep } from "../processors/steps/step.ts";
import { windowEnd, windowStart } from "./names.ts";
import { WindowRuns } from "./window-runs.ts";
import type { StreamingWindow } from "./windows.ts";

const titles = { tumble: "Tumble", hop: "Hop", session: "Session" } as const;

/**
 * Adds the columns `window_start` and `window_end`. For `hop` they are those of the piece that a row lies in, for `session` just the
 * time of the row; the aggregation finds out the rest.
 */
export class WindowAssignmentTransform extends Transform {
	readonly name: string;
	/** Nothing for `session`. */
	readonly #runs: WindowRuns | undefined;
	readonly #actions: CompiledActions;
	/** Position of the time among the computed columns. */
	readonly #time: number;
	/** Where each column of the output comes from. */
	readonly #sources: readonly { readonly from: "input" | "computed" | "start" | "end"; readonly position: number }[];

	/** `actions` compute the arguments of the window function. */
	constructor(header: Header, input: Operator, window: StreamingWindow, actions: ActionsDag) {
		super(header, input);
		this.name = `${titles[window.kind]}WindowAssignmentTransform`;
		if (window.kind !== "session") {
			this.#runs = new WindowRuns(window.unit, window.kind === "hop" ? window.piece : window.size, window.zone, window.scale);
		}
		this.#actions = new CompiledActions(actions, input.header);
		const computed = this.#actions.header;
		this.#time = computed.findIndex(({ name }) => name === window.timeColumn);
		this.#sources = header.map(({ name }) => {
			const position = computed.findIndex((column) => column.name === name);
			if (position >= 0) return { from: "computed", position };
			if (name === windowStart) return { from: "start", position: 0 };
			if (name === windowEnd) return { from: "end", position: 0 };
			return { from: "input", position: input.header.findIndex((column) => column.name === name) };
		});
	}

	protected transform(chunk: Chunk): Chunk {
		if (chunk.rows === 0) return chunk.with(this.header.map(({ type }) => type.createColumn()));
		const computed = this.#actions.run(chunk.columns, chunk.rows).columns;
		const { starts, ends } = this.#windows(computed[this.#time]!.full());
		return chunk.with(
			this.#sources.map(({ from, position }) => {
				if (from === "start") return starts;
				if (from === "end") return ends;
				return (from === "computed" ? computed : chunk.columns)[position]!.full();
			}),
		);
	}

	#windows(times: Column): { starts: Column; ends: Column } {
		if (!this.#runs) return { starts: times, ends: times };
		return this.#runs.windows(this.#actions.header[this.#time]!.type, times as ColumnVector);
	}
}

export class WindowAssignmentStep extends TransformStep {
	readonly name = "WindowAssignmentStep";
	readonly #window: StreamingWindow;
	readonly #actions: ActionsDag;
	readonly #header: Header;

	constructor(input: PlanStep, header: Header, window: StreamingWindow, actions: ActionsDag) {
		super(input);
		this.#window = window;
		this.#actions = actions;
		this.#header = header;
	}

	get traits() {
		return { distinct: true, sorting: true, singleStream: false, streams: true, shuffling: true, rows: true };
	}

	protected override computeOutput([input]: readonly PlanOutput[]): PlanOutput {
		return this.derive(input!, this.#header);
	}

	build([input]: readonly Operator[]): Operator {
		return new WindowAssignmentTransform(this.header, input!, this.#window, this.#actions);
	}

	override modelPipeline([input]: readonly PipelineModel[]): PipelineModel {
		return input!.simple(`${titles[this.#window.kind]}WindowAssignmentTransform`, this.header);
	}
}
