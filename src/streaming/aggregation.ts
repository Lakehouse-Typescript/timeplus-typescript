import type { NameAndType } from "../common/block.ts";
import { DbError } from "../common/errors.ts";
import type { QueryContext } from "../interpreter/context.ts";
import { type AggregationParams, aggregatedHeader, explainAggregation, explainAggregationJson } from "../processors/aggregation-params.ts";
import type { JsonMap } from "../processors/json-text.ts";
import type { Operator } from "../processors/operator.ts";
import type { PipelineModel } from "../processors/pipeline-model.ts";
import type { PlanOutput, PlanStep } from "../processors/plan.ts";
import { TransformStep } from "../processors/steps/step.ts";
import { types } from "../types/index.ts";
import { StreamingAggregatingOperator, SubstreamAggregatingOperator } from "./aggregating-operators.ts";
import type { ColdSettings } from "./cold/cold-store.ts";
import type { EmitParams } from "./emit-params.ts";
import { checkHybridFunctions } from "./hybrid-limits.ts";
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
	/** `optimize_aggregation_emit_on_updates`: leave groups out whose results are the same as before. */
	readonly onlyRealUpdates: boolean;
	/** `default_hash_table = 'hybrid'` */
	readonly hybrid: boolean;
	/** For {@link hybrid}: when groups leave the memory, and when they are forgotten. */
	readonly cold?: ColdSettings | undefined;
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

function shufflingError(title: string, emit = "", firstKey = "key_col1"): string {
	return (
		`Data shuffling is required for multiple shards for ${title}. Shuffle data by \`shuffle by\` or use query setting ` +
		"allow_independent_shard_processing=true if the data is already shuffled. For example, SELECT ... SHUFFLE BY key_col1, key_col2, ... " +
		`GROUP BY ${firstKey}, key_col2, ...${emit};`
	);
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
		const { hasSubstreams } = this;
		return { distinct: false, sorting: false, singleStream: !hasSubstreams, streams: hasSubstreams, shuffling: hasSubstreams, rows: false };
	}

	protected override computeOutput([input]: readonly PlanOutput[]): PlanOutput {
		const { emitVersion, emitChangelog } = this.params;
		const more: NameAndType[] = [];
		if (emitVersion) more.push({ name: emitVersionColumn, type: types.int64 });
		if (emitChangelog) more.push({ name: "_tp_delta", type: types.int8 });
		return this.derive(input!, [...aggregatedHeader(input!.header, this.params, true), ...more]);
	}

	/** Inputs have no key in common, so that each can be grouped alone. */
	#isApart(context: QueryContext): boolean {
		const { settings } = context;
		if (settings.bool("keys_already_sharded") || settings.bool("allow_independent_shard_processing")) return true;
		const { shuffledBy } = this.input.output;
		return shuffledBy?.kind === "light" && shuffledBy.columns.every((name) => this.params.keys.includes(name));
	}

	/** Refuses combinations that cannot be computed. */
	#check(needsShuffling: boolean): void {
		const { emitChangelog, grouping, emit, hybrid } = this.params;
		const { mode } = emit;
		const unsupported = (message: string): never => {
			throw new DbError("UNSUPPORTED", message);
		};
		if (this.hasSubstreams) {
			if (emitChangelog && grouping !== "other") unsupported("Only support streaming global aggregation emit changelog");
			if (hybrid) unsupported("Substream aggregating does not support hybrid aggregator, use memory aggregator instead");
			if (mode === "per event") unsupported("Substream aggregating with emit mode 'PerEvent' is not supported");
			if (mode === "after session close") unsupported("Substream aggregating with emit mode 'AfterSessionClose' is not supported");
		} else {
			if (emitChangelog) {
				if (grouping !== "other") unsupported("EMIT CHANGELOG is only supported in Streaming Global Aggregation");
				if (mode === "after session close") unsupported("EMIT CHANGELOG with AFTER KEY EXPIRE is not supported");
				if (mode === "per event") unsupported("EMIT CHANGELOG with PER EVENT is not supported");
			}
			if (mode === "after session close" && grouping !== "other") {
				unsupported("'EMIT AFTER SESSION CLOSE' can only be used in global aggregation");
			}
			if (needsShuffling) {
				if (mode === "after session close")
					unsupported(shufflingError("`EMIT AFTER SESSION CLOSE`", " EMIT AFTER SESSION CLOSE...", "key_co1"));
				if (mode === "per event") unsupported(shufflingError("`EMIT PER EVENT`", " EMIT PER EVENT ..."));
				if (emit.window?.kind === "session") unsupported(shufflingError("session window"));
				if (grouping === "user defined") unsupported(shufflingError("user-defined emit strategy"));
			}
		}
		if (hybrid) checkHybridFunctions(this.params.aggregates.map((aggregate) => aggregate.function));
		if (emitChangelog && this.params.emitVersion) unsupported("'emit_version()' is not supported in global aggregation emit changelog");
	}

	build([input]: readonly Operator[], context: QueryContext): Operator {
		const isApart = this.#isApart(context);
		this.#check(input!.streams > 1 && !isApart);
		const name = this.#processor;
		if (this.hasSubstreams) return new SubstreamAggregatingOperator(name, this.header, input!, this.params, Date.now);
		return new StreamingAggregatingOperator(name, this.header, input!, this.params, isApart, Date.now);
	}

	get #processor(): string {
		const { grouping, emit, hybrid, emitChangelog } = this.params;
		if (grouping === "other" && emit.mode === "after session close") return "HybridGlobalAggregatingTransformWithSessionKey";
		const kind = grouping === "user defined" ? "UserDefinedEmitStrategy" : grouping === "other" ? "Global" : titles[emit.window!.kind];
		if (this.hasSubstreams) return `${kind}AggregatingTransformWithSubstream`;
		return `${emitChangelog ? "Changelog" : ""}${hybrid ? "Hybrid" : ""}${kind}AggregatingTransform`;
	}

	override describeActions(): string[] {
		const title = `${this.params.hybrid ? "Hybrid" : "Memory"}Aggregator:`;
		return explainAggregation(this.params).map((line) => (line === "Aggregates:" ? title : line));
	}

	override describeActionsJson(map: JsonMap): void {
		explainAggregationJson(this.params, map);
	}

	override modelPipeline([input]: readonly PipelineModel[], context: QueryContext): PipelineModel {
		const isApart = this.#isApart(context);
		this.#check(input!.streams > 1 && !isApart);
		const model = input!.dropTotals().dropExtremes().simple(this.#processor, this.header);
		return this.hasSubstreams || isApart ? model : model.resize(1);
	}
}
