import { aggregateCombinators } from "../../aggregates/factory.ts";
import { LibcxxMap } from "../../aggregates/hash-map-order.ts";
import { DbError } from "../../common/errors.ts";
import {
	type ColumnDeclaration,
	cloneNode,
	columnName,
	type Expression,
	type FunctionCall,
	formatNode,
	type Identifier,
	type SelectQuery,
	type SelectUnion,
	type Subquery,
	type TableExpression,
} from "../../parser/index.ts";
import { call } from "../tree.ts";
import { collectCalls, isWindowCall, resultName } from "./collect.ts";
import type { Rewritable, RewriteContext } from "./context.ts";
import { aliasOf, deltaColumn, eventTimeColumn, literalOf, nameOf, rewrite, sameTree, setAlias, visitChildren } from "./walk.ts";

/** What is different in queries over streams. */

/** Whether a query joins, and whether it has aggregate or window functions. Subqueries do not count. */
export function analyzeShape(select: SelectQuery, context: RewriteContext): { join: boolean; aggregates: boolean } {
	const aggregates =
		select.groupBy !== undefined ||
		select.groupingSets !== undefined ||
		collectCalls(select, context, true).length > 0 ||
		collectCalls(select, context, false).length > 0;
	return { join: (select.from?.length ?? 0) >= 2, aggregates };
}

const streamingNames = new Map([
	["neighbor", "__streaming_neighbor"],
	["row_number", "__streaming_row_number"],
	["now64", "__streaming_now64"],
	["now", "__streaming_now"],
]);

/** Aggregate functions that can take rows away again, and those that cannot. */
const retractableNames = new Map<string, string | undefined>([
	["count", "__count_retract"],
	["sum", "__sum_retract"],
	["sum_kahan", "__sum_kahan_retract"],
	["sum_with_overflow", "__sum_with_overflow_retract"],
	["avg", "__avg_retract"],
	["max", "__max_retract"],
	["min", "__min_retract"],
	["arg_min", "__arg_min_retract"],
	["arg_max", "__arg_max_retract"],
	["min_k", "__min_k_retract"],
	["max_k", "__max_k_retract"],
	["unique", "__unique_retract"],
	["unique_exact", "__unique_exact_retract"],
	["group_uniq_array", "__group_uniq_array_retract"],
	["group_array", "__group_array_retract"],
	["group_array_sorted", "__group_array_sorted_retract"],
	...["latest", "earliest", "first_value", "last_value", "top_k", "median", "quantile", "p90", "p95", "p99", "moving_sum"].map(
		(name) => [name, undefined] as const,
	),
]);

const privateNames = new Set([
	...streamingNames.values(),
	...["count", "sum", "sum_kahan", "sum_with_overflow", "avg", "max", "min", "arg_min", "arg_max", "unique", "unique_exact"].map(
		(name) => `__${name}_retract`,
	),
]);

/** The function that also takes `_tp_delta`: `count_distinct_if` → `__count_retract_distinct_retract_if`. */
function retractableName(name: string, context: RewriteContext): string | undefined {
	const unsupported = (): never => {
		throw new DbError("NOT_IMPLEMENTED", `${name} aggregation function is not supported in changelog query processing`);
	};
	let base = name.toLowerCase();
	let suffixes = "";
	while (!retractableNames.has(base)) {
		const suffix = aggregateCombinators().find((combinator) => base.endsWith(combinator.name))?.name;
		if (!suffix) return context.findAggregateFunction(name)?.userDefined ? name : undefined;
		if (suffix !== "_if" && suffix !== "_distinct" && suffix !== "_distinct_retract") unsupported();
		base = base.slice(0, -suffix.length);
		suffixes = (suffix === "_distinct" ? "_distinct_retract" : suffix) + suffixes;
	}
	return (retractableNames.get(base) ?? unsupported()) + suffixes;
}

/** The query keeps the name that was written. */
function substitute(node: FunctionCall, name: string): void {
	node.coveredName ??= node.name;
	node.name = name;
}

export interface StreamingFunctionOptions {
	readonly streaming: boolean;
	/** The rows of the input have `_tp_delta`. */
	readonly changelog: boolean;
	/** Set if the query reads from `tumble`, `hop` or `session`. */
	readonly window?: "Tumble" | "Hop" | "Session" | undefined;
}

/** Streaming functions in place of others: `now` → `__streaming_now`, `count` → `__count_retract` for changelogs. */
export function substituteStreamingFunctions(
	select: SelectQuery,
	{ streaming, changelog, window }: StreamingFunctionOptions,
	context: RewriteContext,
): { emitVersion: boolean } {
	let emitVersion = false;
	const change = (node: FunctionCall): void => {
		if (node.name === "emit_version") emitVersion = true;
		else if (isWindowCall(node)) return;
		else if (!streaming) {
			if (!privateNames.has(node.name)) return;
			throw new DbError("FUNCTION_NOT_ALLOWED", `${node.name} function is private and is not supposed to be used directly in a query`);
		} else {
			const lower = node.name.toLowerCase();
			const streamingName = streamingNames.get(lower);
			if (streamingName) substitute(node, streamingName);
			else if (!context.findAggregateFunction(node.name)) return;
			else if (changelog) addDeltaArgument(node, retractableName(node.name, context));
			else if (lower.includes("_distinct_retract")) {
				throw new DbError(
					"FUNCTION_NOT_ALLOWED",
					`The function '${lower}' is not supported in the current stream mode. Consider using the '_distinct' suffix instead of '_distinct_retract'.`,
				);
			} else if (lower.includes("_distinct") && !lower.includes("_distinct_streaming")) {
				substitute(node, lower.replace("_distinct", "_distinct_streaming"));
			}
		}
	};
	rewrite(
		select,
		(node) => {
			if (node.kind === "function") change(node);
			return node;
		},
		{ bottomUp: true },
	);
	if (window && changelog) {
		throw new DbError("NOT_IMPLEMENTED", `The window '${window}' is not supported in changelog query processing`);
	}
	return { emitVersion };
}

/** Throws if a query with `emit_version()` does not aggregate a stream. */
export function checkEmitVersion({ streaming, aggregates }: { streaming: boolean; aggregates: boolean }): void {
	if (!streaming) throw new DbError("UNSUPPORTED", "emit_version() shall be only used in streaming query");
	if (!aggregates) throw new DbError("UNSUPPORTED", "emit_version() shall be only used along with streaming aggregations");
}

function addDeltaArgument(node: FunctionCall, name: string | undefined): void {
	if (!name) return;
	node.codeName ??= formatNode(setAlias({ ...node }, ""));
	node.name = name;
	const delta: Identifier = { kind: "identifier", parts: [deltaColumn] };
	// The condition of `_if` stays last.
	const position = node.args.length - (name.endsWith("_if") ? 1 : 0);
	if ((name === "__count_retract" || name === "__count_retract_if") && position > 0) node.args[0] = delta;
	else node.args.splice(position, 0, delta);
}

/** The functions of the list of columns by what they are. */
interface FoundFunctions {
	readonly aggregates: FunctionCall[];
	readonly aggregatesOver: FunctionCall[];
	readonly stateful: FunctionCall[];
	readonly statefulOver: FunctionCall[];
}

/** Turns `lag(x) OVER (PARTITION BY id)` into `PARTITION BY id` of the query, and adds the keys to `GROUP BY` if there are aggregates. */
export function rewritePartitionBy(select: SelectQuery, context: RewriteContext): void {
	const found: FoundFunctions = { aggregates: [], aggregatesOver: [], stateful: [], statefulOver: [] };
	const visit = (node: Rewritable): void => {
		if (node.kind === "select") {
			visitChildren(node, {
				expression(child, place) {
					if (place === "select") visit(child);
					return child;
				},
			});
			rewriteStatefulOver(node, found);
			addPartitionToGroup(node, found);
			return;
		}
		if (node.kind === "function") {
			const isOver = isWindowCall(node);
			if (context.findAggregateFunction(node.name)) found[isOver ? "aggregatesOver" : "aggregates"].push(node);
			else if (context.findFunction(node.name)?.stateful) found[isOver ? "statefulOver" : "stateful"].push(node);
		}
		visitChildren(node, {
			expression(child) {
				visit(child);
				return child;
			},
			select: visit,
		});
	};
	visit(select);
}

function rewriteStatefulOver(select: SelectQuery, { aggregates, aggregatesOver, stateful, statefulOver }: FoundFunctions): void {
	const [first] = statefulOver;
	if (!first) return;
	const conflicts = [
		["aggregate over function", aggregatesOver],
		["stateful function", stateful],
		["aggregate function", aggregates],
	] as const;
	for (const [kind, functions] of conflicts) {
		if (!functions[0]) continue;
		throw new DbError(
			"NOT_IMPLEMENTED",
			`Conflicting functions detected: stateful over function '${formatNode(first)}' and ${kind} '${formatNode(functions[0])}' within the same layer are not supported. ` +
				"Please ensure that stateful over functions are used in isolation or split them into separate layers to avoid conflicts.",
		);
	}
	let partitionBy = select.partitionBy;
	const areSimple = statefulOver.every(({ window }) => {
		if (!window?.partitionBy || window.orderBy || window.frame) return false;
		partitionBy ??= window.partitionBy;
		return sameTree(partitionBy, window.partitionBy);
	});
	if (!areSimple) {
		throw new DbError(
			"NOT_IMPLEMENTED",
			`Stateful over function '${formatNode(first)}' is not supported in non-simple window processing. ` +
				"Please ensure that only simple (partition-by-only) and same windows are used",
		);
	}
	for (const node of statefulOver) {
		delete node.window;
		delete node.windowName;
	}
	stateful.push(...statefulOver.splice(0));
	select.partitionBy = cloneNode(partitionBy!);
}

function addPartitionToGroup(select: SelectQuery, { aggregates }: FoundFunctions): void {
	const { partitionBy, groupBy } = select;
	if (!partitionBy) return;
	if (groupBy) {
		const names = new Set(groupBy.map(columnName));
		for (const key of partitionBy) {
			const name = columnName(key);
			if (names.has(name)) continue;
			names.add(name);
			groupBy.push(cloneNode(key));
		}
	} else if (aggregates.length) select.groupBy = cloneNode(partitionBy);
}

/** Calls of `json_value` with the same column. */
interface JsonColumn {
	readonly column: Identifier;
	/** By path; in the order in which the paths come. */
	readonly paths: Map<string, FunctionCall[]>;
}

/** `raw:a, raw:b` parse `raw` only once, with `json_values(raw, 'a', 'b')` in `WITH`. */
export function shareJsonValues(select: SelectQuery): void {
	const columns = new LibcxxMap<JsonColumn>();
	const walkCalls = (change: (node: Expression) => Expression): void => {
		rewrite(select, change, { bottomUp: true, enter: (_child, _parent, place) => place !== "array_join" });
	};
	walkCalls((node) => {
		if (node.kind !== "function" || node.name !== "json_value") return node;
		if (node.args.length !== 2) {
			throw new DbError("NUMBER_OF_ARGUMENTS_DOESNT_MATCH", "'The json_value' function require 2 arguments: (json_str, elem_path)");
		}
		const [column, path] = node.args as [Expression, Expression];
		if (column.kind !== "identifier") return node;
		if (path.kind !== "literal") {
			throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", "The second argument (elem_path) of 'json_value' must be constant string");
		}
		if (path.value.type !== "string") throw new DbError("BAD_GET", `Bad get: has ${path.value.type}, requested string`);
		const text = path.value.value;
		const name = nameOf(column);
		let found = columns.get(name);
		if (!found) {
			found = { column, paths: new Map() };
			columns.add(name, found);
		}
		const calls = found.paths.get(text);
		if (calls) calls.push(node);
		else found.paths.set(text, [node]);
		return node;
	});

	const replacements = new Map<Expression, Expression>();
	const shared: Expression[] = [];
	/** All but the first call with a path take the result of the first one. */
	const refer = (name: string, calls: readonly FunctionCall[]): void => {
		for (const node of calls) {
			if (node === calls[0]) continue;
			const ownName = resultName(node);
			replacements.set(node, { kind: "identifier", parts: [name], ...(ownName !== name && { alias: ownName }) });
		}
	};
	for (const [key, { column, paths }] of columns.entries()) {
		if (paths.size === 1) {
			const [calls] = paths.values();
			if (calls!.length === 1) continue;
			const name = resultName(calls![0]!);
			calls![0]!.alias = name;
			refer(name, calls!);
			continue;
		}
		const alias = `__json_values_${key}`;
		const values = call("json_values", cloneNode(column), ...Array.from(paths.keys(), literalOf));
		shared.push(setAlias(values, alias));
		[...paths.values()].forEach((calls, i) => {
			const name = resultName(calls[0]!);
			replacements.set(calls[0]!, setAlias(call("array_element", { kind: "identifier", parts: [alias] }, literalOf(i + 1)), name));
			refer(name, calls);
		});
	}
	if (!replacements.size) return;
	walkCalls((node) => replacements.get(node) ?? node);
	if (shared.length)
		select.with = [...(select.with ?? []), ...shared.map((expression) => ({ kind: "with_expression" as const, expression }))];
}

export function emitsChangelog({ emit }: SelectQuery): boolean {
	return emit?.mode === "changelog";
}

/** Makes a query emit a changelog. Gives back whether something has changed. */
export function rewriteAsChangelogQuery(query: SelectUnion): boolean {
	const others = (query.queries as SelectQuery[]).filter((select) => !emitsChangelog(select));
	const [select] = others;
	if (!select) return true;
	if (query.queries.length !== 1) {
		throw new DbError(
			"UNSUPPORTED",
			`Expected exactly one SELECT query to rewrite as a changelog query implicitly, but found ${query.queries.length} queries in the union query. ` +
				"Consider adding 'EMIT CHANGELOG' for each SELECT query manually",
		);
	}
	select.emit = { ...select.emit, kind: "emit", mode: "changelog" };
	return true;
}

/** `stream` → `(SELECT * FROM stream) AS stream`. Undefined if the table is a subquery already. */
export function rewriteAsSubquery(table: TableExpression): Subquery | undefined {
	if (table.subquery) return undefined;
	const { func } = table;
	if (func && !table.alias) throw new DbError("ALIAS_REQUIRED", "Table function requires an alias in this query in this scenario");
	const inner: TableExpression = { kind: "table_expression", ...(func ? { func } : { table: table.table! }) };
	const select: SelectQuery = { kind: "select", select: [{ kind: "asterisk" }], from: [{ kind: "table", table: inner }] };
	table.subquery = { kind: "subquery", query: { kind: "union", queries: [select], modes: [] } };
	if (table.table) table.subquery.cteName = table.table.parts.at(-1)!;
	delete table.table;
	delete table.func;
	return table.subquery;
}

/** Makes a subquery of a table and has it emit a changelog. Gives back whether something has changed. */
export function rewriteAsChangelogSubquery(table: TableExpression, onlySubquery: boolean): boolean {
	if (!table.subquery && onlySubquery) return false;
	const subquery = table.subquery ?? rewriteAsSubquery(table)!;
	return rewriteAsChangelogQuery(subquery.query);
}

/** True for `(SELECT * FROM stream EMIT CHANGELOG)`. */
export function isChangelogSubquery({ query }: Subquery): boolean {
	const [select, ...others] = query.queries;
	if (select?.kind !== "select" || others.length || (select.emit && !emitsChangelog(select))) return false;
	return select.select.length === 1 && select.select[0]!.kind === "asterisk";
}

export interface TrackChangesOptions {
	/** The left or right input has to come as a changelog. */
	readonly trackLeft: boolean;
	readonly trackRight: boolean;
	/** The query itself gives a changelog. */
	readonly changelogOutput: boolean;
	/** `*` of the only table has `_tp_delta`. */
	readonly changelogInput: boolean;
	readonly isSubquery: boolean;
}

/** Makes subqueries emit changelogs and adds `_tp_delta` to the result where it is needed; then it is a required column too. */
export function trackChanges(
	select: SelectQuery,
	{ trackLeft, trackRight, changelogOutput, changelogInput, isSubquery }: TrackChangesOptions,
): { inputRewritten: boolean; deltaRequired: boolean } {
	const [left, right] = (select.from ?? []).flatMap((element) => (element.kind === "table" ? [element.table] : []));
	if (!left) return { inputRewritten: false, deltaRequired: false };
	let inputRewritten = trackLeft && rewriteAsChangelogSubquery(left, !right);
	if (right && trackRight && rewriteAsChangelogSubquery(right, false)) inputRewritten = true;
	if (changelogOutput) {
		addDeltaColumn(select, right !== undefined || changelogInput || inputRewritten, isSubquery, right === undefined);
	}
	return { inputRewritten, deltaRequired: changelogOutput };
}

function addDeltaColumn(select: SelectQuery, inAsterisk: boolean, isSubquery: boolean, isSingle: boolean): void {
	const list = (): string => select.select.map((node) => formatNode(node)).join(", ");
	const severalDeltas = (): never => {
		throw new DbError("NOT_IMPLEMENTED", `Multiple '_tp_delta' columns are found in subquery SELECT : ${list()}. Only one is supported`);
	};
	let found = false;
	for (const node of select.select) {
		if (node.kind === "identifier") {
			const name = nameOf(node);
			if (name === deltaColumn) {
				if (aliasOf(node)) {
					throw new DbError("NOT_IMPLEMENTED", `The identifier '${formatNode(node)}' doesn't support an alias`);
				}
				if (found && isSubquery) severalDeltas();
				found = true;
			} else if (name.endsWith(deltaColumn)) {
				throw new DbError("UNKNOWN_IDENTIFIER", `Unkown identifier '${formatNode(node)}' in select list '${list()}'`);
			}
		} else if (inAsterisk && (node.kind === "asterisk" || (node.kind === "qualified_asterisk" && isSingle))) {
			if (found) severalDeltas();
			found = true;
		}
	}
	if (found) return;
	if (!isSubquery) {
		throw new DbError("INCORRECT_QUERY", "The query with changelog output requires selecting the `_tp_delta` column explicitly");
	}
	select.select.push({ kind: "identifier", parts: [deltaColumn] });
}

/** Throws if the event time of a stream that is to be created has a wrong type. */
export function checkEventTimeColumn(columns: readonly ColumnDeclaration[], isStream: boolean): void {
	const type = columns.find(({ name }) => name === eventTimeColumn)?.type;
	if (isStream && type && type.name !== "datetime64") {
		throw new DbError("ILLEGAL_COLUMN", `The type of ${eventTimeColumn} column must be datetime64, but got ${type.name}`);
	}
}
