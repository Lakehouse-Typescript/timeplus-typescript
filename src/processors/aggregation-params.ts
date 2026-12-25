import { stateTypeOf } from "../aggregates/state-types.ts";
import type { Value } from "../columns/index.ts";
import type { Header, NameAndType } from "../common/block.ts";
import type { EventCounters } from "../common/counters.ts";
import { DbError } from "../common/errors.ts";
import type { Settings } from "../common/settings.ts";
import type { DataType } from "../types/index.ts";
import type { AggregateDescription } from "./descriptions.ts";
import { ARROW, JsonMap } from "./json-text.ts";

/** What a `GROUP BY` has to do. */
export interface AggregationParams {
	/** Names of columns of the input. */
	readonly keys: readonly string[];
	readonly aggregates: readonly AggregateDescription[];
	/** Rows of groups beyond {@link maxRowsToGroupBy} are put together in one row, for `WITH TOTALS`. */
	readonly overflowRow: boolean;
	/** `max_rows_to_group_by`; 0 means no limit. */
	readonly maxRowsToGroupBy: number;
	/** `group_by_overflow_mode` */
	readonly overflowMode: "throw" | "break" | "any";
	/** Without keys and without rows, give no row at all: `empty_result_for_aggregation_by_empty_set`. */
	readonly emptyResultForEmptySet: boolean;
	/** `optimize_group_by_constant_keys` */
	readonly constantKeys: boolean;
	readonly maxBlockSize: number;
	/** `max_bytes_before_external_group_by`; 0 is no limit. */
	readonly externalFrom: number;
	/** `group_by_two_level_threshold` and `group_by_two_level_threshold_bytes`: with less than both of them no group goes to disk. */
	readonly manyGroups: number;
	readonly manyBytes: number;
	/** The input has states of the same functions already. */
	readonly onlyMerge: boolean;
	/** Where to count that a limit was reached. */
	readonly counters?: EventCounters | undefined;
}

export interface AggregationOptions {
	readonly overflowRow?: boolean;
	readonly emptyResultForEmptySet?: boolean;
	readonly onlyMerge?: boolean;
	readonly counters?: EventCounters;
}

/** Takes the limits from the settings. */
export function aggregationParams(
	settings: Settings,
	keys: readonly string[],
	aggregates: readonly AggregateDescription[],
	options: AggregationOptions = {},
): AggregationParams {
	const mode = settings.string("group_by_overflow_mode");
	return {
		keys,
		aggregates,
		overflowRow: options.overflowRow ?? false,
		maxRowsToGroupBy: settings.number("max_rows_to_group_by"),
		overflowMode: mode === "break" || mode === "any" ? mode : "throw",
		emptyResultForEmptySet: options.emptyResultForEmptySet ?? settings.bool("empty_result_for_aggregation_by_empty_set"),
		constantKeys: settings.bool("optimize_group_by_constant_keys"),
		maxBlockSize: settings.number("max_block_size"),
		externalFrom: settings.number("max_bytes_before_external_group_by"),
		manyGroups: settings.number("group_by_two_level_threshold"),
		manyBytes: settings.number("group_by_two_level_threshold_bytes"),
		onlyMerge: options.onlyMerge ?? false,
		counters: options.counters,
	};
}

/** The type of the states of an aggregate function. */
export const stateType = (aggregate: AggregateDescription): DataType => stateTypeOf(aggregate.function);

/** Names and types that an aggregation gives for an input. */
export function aggregatedHeader(input: Header, params: AggregationParams, final: boolean): Header {
	const { keys, aggregates, onlyMerge } = params;
	if (onlyMerge) {
		const results = new Map(aggregates.map((aggregate) => [aggregate.name, aggregate.function.resultType]));
		return input.map(({ name, type }): NameAndType => ({ name, type: (final && results.get(name)) || type }));
	}
	return [
		...keys.map((name): NameAndType => {
			const column = input.find((item) => item.name === name);
			if (!column) throw new DbError("NOT_FOUND_COLUMN_IN_BLOCK", `Not found column ${name} in block`);
			return { name, type: column.type };
		}),
		...aggregates.map((aggregate): NameAndType => {
			return { name: aggregate.name, type: final ? aggregate.function.resultType : stateType(aggregate) };
		}),
	];
}

/** A value as SQL has it. */
export function literalText(value: Value): string {
	if (value === null) return "NULL";
	if (typeof value === "string") return `'${value.replace(/[\\']/g, "\\$&").replace(/\n/g, "\\n").replace(/\t/g, "\\t")}'`;
	if (Array.isArray(value)) return `[${value.map((item) => literalText(item as Value)).join(", ")}]`;
	return String(value);
}

export function explainAggregation(params: AggregationParams): string[] {
	const lines = [`Keys: ${params.keys.join(", ")}`];
	if (params.aggregates.length === 0) return lines;
	lines.push("Aggregates:");
	for (const { name, function: call, parameters, arguments: args } of params.aggregates) {
		const own = call.parameters.length > 0 ? `(${call.parameters.map(literalText).join(", ")})` : "";
		const argumentTypes = call.argumentTypes.map((type) => type.name).join(", ");
		lines.push(`    ${name}`, `      Function: ${call.name}${own}(${argumentTypes})${ARROW}${call.resultType.name}`);
		if (parameters.length > 0) lines.push(`      Parameters: ${parameters.map(literalText).join(", ")}`);
		lines.push(`      Arguments: ${args.join(", ") || "none"}`);
	}
	return lines;
}

export function explainAggregationJson(params: AggregationParams, map: JsonMap): void {
	map.add("Keys", [...params.keys]);
	if (params.aggregates.length === 0) return;
	const list = params.aggregates.map(({ name, function: call, arguments: args }): JsonMap => {
		const described = new JsonMap().add("Name", call.name);
		if (call.parameters.length > 0) described.add("Parameters", call.parameters.map(literalText));
		described.add(
			"Argument Types",
			call.argumentTypes.map((type) => type.name),
		);
		described.add("Result Type", call.resultType.name);
		return new JsonMap()
			.add("Name", name)
			.add("Function", described)
			.add("Arguments", [...args]);
	});
	map.add("Aggregates", list);
}
