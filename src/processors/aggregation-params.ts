import { AggregateFunctionType } from "../aggregates/aggregate-function.ts";
import type { Value } from "../columns/index.ts";
import type { Header, NameAndType } from "../common/block.ts";
import { DbError } from "../common/errors.ts";
import type { Settings } from "../common/settings.ts";
import type { DataType } from "../types/index.ts";
import type { AggregateDescription } from "./descriptions.ts";
import { JsonMap } from "./json-text.ts";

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
	/** `empty_result_for_aggregation_by_constant_keys_on_empty_set` holds for keys that are all constant. */
	readonly constantKeys: boolean;
	readonly maxBlockSize: number;
	/** The input has states of the same functions already. */
	readonly onlyMerge: boolean;
}

export interface AggregationOptions {
	readonly overflowRow?: boolean;
	readonly emptyResultForEmptySet?: boolean;
	readonly onlyMerge?: boolean;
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
		onlyMerge: options.onlyMerge ?? false,
	};
}

/** The type of the states of an aggregate function. */
export function stateType(aggregate: AggregateDescription): DataType {
	const { function: call } = aggregate;
	const parameters = call.parameters.length > 0 ? `(${call.parameters.map(literalText).join(", ")})` : "";
	const args = call.argumentTypes.map((type) => `, ${type.name}`).join("");
	return new AggregateFunctionType(call, `aggregate_function(${call.name}${parameters}${args})`);
}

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
		lines.push(`    ${name}`, `      Function: ${call.name}${own}(${argumentTypes}) \u2192 ${call.resultType.name}`);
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
