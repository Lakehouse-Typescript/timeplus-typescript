import type { Column } from "../columns/index.ts";
import type { Header } from "../common/block.ts";
import { type ActionsDag, CompiledActions } from "../interpreter/actions.ts";
import type { Chunk } from "../processors/chunk.ts";
import { type Operator, Transform } from "../processors/operator.ts";
import type { PipelineModel } from "../processors/pipeline-model.ts";
import type { PlanOutput, PlanStep } from "../processors/plan.ts";
import { TransformStep } from "../processors/steps/step.ts";
import { type DataType, isDateTime64 } from "../types/index.ts";
import { timestampColumn } from "./names.ts";

/** An expression for the time of rows. */
export interface TimestampExpression {
	/** Gives one column, {@link timestampColumn}. */
	readonly actions: ActionsDag;
	readonly inputs: readonly string[];
	/** It is `now()` or `now64()`, the time at which a row is worked on. */
	readonly isNow: boolean;
}

/** From then on rows are taken for new ones. */
const catchUpTime = 1000;

/** Adds the time of each row. */
export class TimestampTransform extends Transform {
	readonly name = "TimestampTransform";
	readonly #actions: CompiledActions;
	/** Position of the time in the output; behind it all columns of the input have moved. */
	readonly #position: number;
	readonly #type: DataType;
	/** Old rows are given the time at which they came in, as if they were new. */
	#replays: boolean;

	constructor(header: Header, input: Operator, { actions, isNow }: TimestampExpression, replays: boolean) {
		super(header, input);
		this.#actions = new CompiledActions(actions, input.header);
		this.#position = header.findIndex(({ name }) => name === timestampColumn);
		this.#type = header[this.#position]!.type;
		this.#replays = replays && isNow;
	}

	protected transform(chunk: Chunk): Chunk {
		const { columns, rows } = chunk;
		if (rows === 0) return chunk.with(this.header.map(({ type }) => type.createColumn()));
		const time = this.#replayedTime(chunk) ?? this.#actions.run(columns, rows).columns[0]!.full();
		return chunk.with(columns.toSpliced(this.#position, 0, time));
	}

	#replayedTime({ context, rows }: Chunk): Column | undefined {
		if (!this.#replays) return undefined;
		const appended = context?.appendTime;
		if (appended === undefined || Date.now() - appended < catchUpTime) {
			this.#replays = false;
			return undefined;
		}
		const type = this.#type;
		const value = isDateTime64(type) ? (BigInt(appended) * 10n ** BigInt(type.scale)) / 1000n : Math.floor(appended / 1000);
		return type.columnOf(new Array(rows).fill(value));
	}
}

export class TimestampStep extends TransformStep {
	readonly name = "TimestampTransformStep";
	readonly #expression: TimestampExpression;
	readonly #replays: boolean;

	/** `replays` is set if the query starts somewhere in the past. */
	constructor(input: PlanStep, expression: TimestampExpression, replays: boolean) {
		super(input);
		this.#expression = expression;
		this.#replays = replays;
	}

	get traits() {
		return { distinct: true, sorting: true, singleStream: false, streams: true, shuffling: true, rows: true };
	}

	protected override computeOutput([input]: readonly PlanOutput[]): PlanOutput {
		const { header } = input!;
		if (header.some(({ name }) => name === timestampColumn)) return this.derive(input!, header);
		const { type } = this.#expression.actions.outputs[0]!;
		return this.derive(input!, [...header, { name: timestampColumn, type }]);
	}

	build([input]: readonly Operator[]): Operator {
		return new TimestampTransform(this.header, input!, this.#expression, this.#replays);
	}

	override modelPipeline([input]: readonly PipelineModel[]): PipelineModel {
		return input!.simple("TimestampTransform", this.header);
	}
}
