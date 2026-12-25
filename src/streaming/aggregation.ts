import type { NameAndType } from "../common/block.ts";
import { DbError } from "../common/errors.ts";
import { type AggregationParams, aggregatedHeader, explainAggregation, explainAggregationJson } from "../processors/aggregation-params.ts";
import type { JsonMap } from "../processors/json-text.ts";
import type { Operator } from "../processors/operator.ts";
import type { PipelineModel } from "../processors/pipeline-model.ts";
import type { PlanOutput, PlanStep } from "../processors/plan.ts";
import { TransformStep } from "../processors/steps/step.ts";
import { types } from "../types/index.ts";
import type { EmitParams } from "./emit-params.ts";
import { emitVersionColumn } from "./names.ts";

/** What makes groups come out: the end of a window, the time or changes, or the aggregate function itself. */
export type StreamingGrouping = "window start" | "window end" | "other" | "user defined";

export interface StreamingAggregationParams extends AggregationParams {
	readonly emit: EmitParams;
	readonly grouping: StreamingGrouping;
	/** So many of the keys are `window_start` and `window_end`; they come first. */
	readonly windowKeys: number;
	/** Position of `_tp_delta` in the input if the input is a changelog. */
	readonly delta: number | undefined;
	/**
	 * `updates` remembers which groups have changed since the last result, `retractions` also what the last result said about them.
	 */
	readonly tracking: "none" | "updates" | "retractions";
	/** Add `emit_version()`, which counts the results. */
	readonly emitVersion: boolean;
	/** Give a changelog with `_tp_delta`. */
	readonly emitChangelog: boolean;
	/** `keep_windows`: results are given for so many windows that have closed before too. */
	readonly keepWindows: number;
	/** `optimize_aggregation_emit_on_updates`: leave groups out whose results are the same as before. */
	readonly onlyRealUpdates: boolean;
	/** `aggregation_backfill_key_unique`: the history has no key twice. */
	readonly historyIsUnique: boolean;
	/** `aggregate_state_ttl_sec`: groups without rows for so many seconds are forgotten; -1 for never. */
	readonly stateTtl: number;
	/** `default_hash_table = 'hybrid'` */
	readonly hybrid: boolean;
	/** `EMIT AFTER SESSION CLOSE` */
	readonly sessionKey?: SessionKeyParams | undefined;
}

/** `EMIT AFTER SESSION CLOSE`, with what it needs of the input. */
export interface SessionKeyParams {
	/** Positions of columns of the input. */
	readonly time: number;
	readonly start: number | undefined;
	readonly end: number | undefined;
	/** In ticks of the column with the time. */
	readonly maxSpan: bigint;
	/** Milliseconds. */
	readonly timeout: number;
	readonly onlyMaxSpan: boolean;
	readonly mergeOpenSessions: boolean;
	readonly includeEnd: boolean;
}

const titles = { tumble: "Tumble", hop: "Hop", session: "Session" } as const;

/** `GROUP BY` over a stream. */
export class StreamingAggregatingStep extends TransformStep {
	readonly name: string;
	readonly params: StreamingAggregationParams;

	constructor(input: PlanStep, params: StreamingAggregationParams) {
		super(input);
		this.params = params;
		this.name = this.hasSubstreams ? "AggregatingWithSubstream" : `${params.hybrid ? "Hybrid" : ""}${this.#kind}`;
	}

	get hasSubstreams(): boolean {
		return this.input.output.shuffledBy?.kind === "substream";
	}

	get #kind(): string {
		const { grouping, emit } = this.params;
		if (grouping === "user defined") return "UserDefinedStreamingAggregating";
		if (grouping !== "other") return `${titles[emit.window!.kind]}StreamingAggregating`;
		return `GlobalStreamingAggregating${emit.mode === "after session close" ? "WithSessionKey" : ""}`;
	}

	get traits() {
		return { distinct: false, sorting: false, singleStream: false, streams: false, rows: false };
	}

	protected override computeOutput([input]: readonly PlanOutput[]): PlanOutput {
		const { emitVersion, emitChangelog } = this.params;
		const more: NameAndType[] = [];
		if (emitVersion) more.push({ name: emitVersionColumn, type: types.int64 });
		if (emitChangelog) more.push({ name: "_tp_delta", type: types.int8 });
		return this.derive(input!, [...aggregatedHeader(input!.header, this.params, true), ...more]);
	}

	/** Combinations that cannot be computed. */
	#check(): void {
		const { emitChangelog, grouping, emit } = this.params;
		const unsupported = (message: string): never => {
			throw new DbError("UNSUPPORTED", message);
		};
		if (emitChangelog) {
			if (grouping !== "other") unsupported("EMIT CHANGELOG is only supported in Streaming Global Aggregation");
			if (emit.mode === "after session close") unsupported("EMIT CHANGELOG with AFTER KEY EXPIRE is not supported");
			if (emit.mode === "per event") unsupported("EMIT CHANGELOG with PER EVENT is not supported");
		}
		if (emit.mode === "after session close" && grouping !== "other") {
			unsupported("'EMIT AFTER SESSION CLOSE' can only be used in global aggregation");
		}
	}

	build(_inputs: readonly Operator[]): Operator {
		this.#check();
		throw new DbError("NOT_IMPLEMENTED", "aggregation over streams");
	}

	override describeActions(): string[] {
		const title = `${this.params.hybrid ? "Hybrid" : "Memory"}Aggregator:`;
		return explainAggregation(this.params).map((line) => (line === "Aggregates:" ? title : line));
	}

	override describeActionsJson(map: JsonMap): void {
		explainAggregationJson(this.params, map);
	}

	override modelPipeline([input]: readonly PipelineModel[]): PipelineModel {
		return input!.simple(`${this.#kind.replace("StreamingAggregating", "Aggregating")}Transform`, this.header);
	}
}
