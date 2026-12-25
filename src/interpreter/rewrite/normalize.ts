import { findAggregateFamily } from "../../aggregates/aggregate-function.ts";
import { DbError } from "../../common/errors.ts";
import { cloneNode, columnName, type Expression, type FunctionCall, type SelectQuery } from "../../parser/index.ts";
import type { Aliases } from "../tables.ts";
import { call, lambdaParameters } from "../tree.ts";
import { collectAliases, markTableIdentifiers, replaceAliases } from "./aliases.ts";
import type { Rewritable, RewriteContext } from "./context.ts";
import { aliasOf, literalOf, nameOf, rewrite, setAlias, visitChildren, visitFunctions, visitQueries } from "./walk.ts";

export interface NormalizeOptions {
	/** Drop all aliases. */
	readonly ignoreAlias?: boolean;
	/** `x + 1 AS x` is fine in queries (the default), but not in the definition of a table. */
	readonly allowSelfAliases?: boolean;
	/** Leave parameters of the query as they are: the query is that of a view with parameters. */
	readonly keepParameters?: boolean;
}

/** `TreeRewriter::normalize`: names of functions, aliases in place of their names, positional arguments and so on. */
export function normalizeQuery<T extends Rewritable>(
	query: T,
	sourceColumns: ReadonlySet<string>,
	context: RewriteContext,
	{ ignoreAlias = false, allowSelfAliases = true, keepParameters = false }: NormalizeOptions = {},
): { query: T; aliases: Aliases } {
	const { settings } = context;
	let root = expandSqlFunctions(query, context);
	renameDistinct(root, settings.string("count_distinct_implementation"));
	rewrite(root, replaceExists, { subqueries: true, bottomUp: true });
	if (settings.bool("enable_positional_arguments")) visitQueries(root, (select) => replacePositionalArguments(select, context), true);
	if (settings.bool("transform_null_in")) renameNullIn(root);
	if (settings.bool("optimize_fuse_sum_count_avg") && settings.bool("optimize_syntax_fuse_functions")) fuseSumAndCount(root);
	addOrNull(root, settings.bool("aggregate_functions_null_for_empty"), context);

	const aliases: Aliases = new Map();
	collectAliases(root, aliases, context.counters);
	markTableIdentifiers(root, aliases);
	if (settings.bool("normalize_function_names")) normalizeFunctionNames(root, context);
	root = replaceAliases(root, aliases, { settings, sourceColumns, ignoreAlias, allowSelfAliases, keepParameters });
	return { query: root, aliases };
}

/** Puts the bodies of functions made with `CREATE FUNCTION … AS (x) -> …` in place of their calls. */
export function expandSqlFunctions<T extends Rewritable>(root: T, context: RewriteContext): T {
	if (!context.sqlFunction) return root;
	const active = new Set<string>();

	function expand(node: FunctionCall): Expression {
		if (active.has(node.name)) {
			throw new DbError("UNSUPPORTED_METHOD", `Recursive function call detected during function call ${node.name}`);
		}
		const lambda = context.sqlFunction!(node.name);
		if (!lambda) return node;
		const parameters = lambdaParameters(lambda);
		if (node.args.length !== parameters.length) {
			throw new DbError(
				"UNSUPPORTED_METHOD",
				`Function ${node.name} expects ${parameters.length} arguments actual arguments ${node.args.length}`,
			);
		}
		const values = new Map(parameters.map((parameter, i) => [parameter.kind === "identifier" ? nameOf(parameter) : "", node.args[i]!]));
		active.add(node.name);
		const fill = (child: Expression): Expression => {
			const inner = child.kind === "function" ? expand(child) : child;
			const value = inner.kind === "identifier" ? values.get(nameOf(inner)) : undefined;
			if (value) {
				const copy = cloneNode(value);
				return aliasOf(inner) ? setAlias(copy, aliasOf(inner)) : copy;
			}
			if (inner.kind !== "identifier")
				visitChildren(inner, { expression: fill, select: (query) => visitChildren(query, { expression: fill }) });
			return inner;
		};
		const body = fill(cloneNode(lambda.args[1]!));
		active.delete(node.name);
		return aliasOf(node) ? setAlias(body, aliasOf(node)) : body;
	}

	return rewrite(root, (node) => (node.kind === "function" ? expand(node) : node), { subqueries: true });
}

/** `count_distinct` is another function, and `sum_if_distinct` is `sum_distinct_if`. */
function renameDistinct(root: Rewritable, countDistinct: string): void {
	visitFunctions(root, (node) => {
		const lower = node.name.toLowerCase();
		if (lower === "count_distinct") node.name = countDistinct;
		else if (lower === "count_if_distinct") node.name = `${countDistinct}_if`;
		else if (lower.endsWith("if_distinct")) node.name = `${node.name.slice(0, -"if_distinct".length)}distinct_if`;
	});
}

/** `EXISTS (subquery)` → `1 IN (SELECT 1 FROM subquery LIMIT 1)` */
function replaceExists(node: Expression): Expression {
	if (node.kind !== "function" || node.name !== "exists" || node.args.length !== 1) return node;
	const [subquery] = node.args;
	if (subquery?.kind !== "subquery") return node;
	const select: SelectQuery = {
		kind: "select",
		select: [literalOf(1)],
		from: [{ kind: "table", table: { kind: "table_expression", subquery } }],
		limit: literalOf(1),
	};
	return call("in", literalOf(1), { kind: "subquery", query: { kind: "union", queries: [select], modes: [] } });
}

const clauseNames = { groupBy: "GROUP BY", orderBy: "ORDER BY", limitBy: "LIMIT BY" } as const;

/** `GROUP BY 1` means the first column of the result. */
export function replacePositionalArguments(select: SelectQuery, context: RewriteContext): void {
	const checkNoAggregates = (node: Expression): void => {
		if (node.kind !== "function") return;
		if (context.findAggregateFunction(node.name)) {
			throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", "Illegal value (aggregate function) for positional argument in GROUP BY");
		}
		node.args.forEach(checkNoAggregates);
	};
	const replaceIn = (clause: keyof typeof clauseNames) => (node: Expression) => {
		if (node.kind !== "literal" || node.alias || node.value.type !== "uint64") return node;
		const position = node.value.value;
		const column = position > 0n ? select.select[Number(position) - 1] : undefined;
		if (!column) {
			throw new DbError(
				"ILLEGAL_TYPE_OF_ARGUMENT",
				`Positional argument out of bounds: ${position} (expected in range [1, ${select.select.length}]`,
			);
		}
		if (column.kind !== "identifier" && column.kind !== "literal" && column.kind !== "function") {
			throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", `Illegal value for positional argument in ${clauseNames[clause]}`);
		}
		if (clause === "groupBy") checkNoAggregates(column);
		return cloneNode(column);
	};
	if (select.groupBy) select.groupBy = select.groupBy.map(replaceIn("groupBy"));
	for (const element of select.orderBy ?? []) element.expression = replaceIn("orderBy")(element.expression);
	if (select.limitBy) select.limitBy.by = select.limitBy.by.map(replaceIn("limitBy"));
}

const nullInNames = new Map([
	["in", "null_in"],
	["not_in", "not_null_in"],
	["global_in", "global_null_in"],
	["global_not_in", "global_not_null_in"],
]);

function renameNullIn(root: Rewritable): void {
	visitFunctions(root, (node) => {
		node.name = nullInNames.get(node.name.toLowerCase()) ?? node.name;
	});
}

/** `sum(x)` and `count(x)` of the same argument are computed once, as parts of `sum_count(x)`. */
function fuseSumAndCount(root: Rewritable): void {
	const byArgument = new Map<string, FunctionCall[]>();
	visitFunctions(root, (node) => {
		if (!["sum", "avg", "count"].includes(node.name) || !node.args.length) return;
		const argument = columnName(node.args[0]!);
		const calls = byArgument.get(argument);
		if (calls) calls.push(node);
		else byArgument.set(argument, [node]);
	});
	for (const [argument, calls] of byArgument) {
		if (new Set(calls.map(({ name }) => name)).size < 2) continue;
		const part = (index: number): FunctionCall =>
			call("tuple_element", call("sum_count", { kind: "identifier", parts: [argument] }), literalOf(index));
		for (const node of calls) {
			if (node.name === "avg") {
				node.name = "divide";
				node.args = [part(1), part(2)];
			} else {
				const { name, args } = part(node.name === "sum" ? 1 : 2);
				node.name = name;
				node.args = args;
			}
		}
	}
}

const orNull = "_or_null";

/** Adds `_or_null` to aggregate functions if asked to, and puts it in front of other combinators. */
function addOrNull(root: Rewritable, add: boolean, context: RewriteContext): void {
	const canBeNull = (name: string): boolean => {
		const traits = context.findAggregateFunction(name);
		return traits !== undefined && !traits.defaultWhenEmpty;
	};
	visitFunctions(root, (node) => {
		if (add && !node.name.endsWith(orNull) && canBeNull(node.name)) node.name += orNull;
		if (node.name.endsWith(orNull) && canBeNull(node.name)) node.name = moveOrNull(node.name.slice(0, -orNull.length));
	});
}

/** Proton takes away less than the length of the combinator, so the results have some letters twice and are no functions. */
function moveOrNull(name: string): string {
	const combinators = [
		["_merge_state", 10],
		["_merge", 5],
		["_state", 5],
		["_if", 2],
	] as const;
	for (const [suffix, length] of combinators) if (name.endsWith(suffix)) return name.slice(0, -length) + orNull + suffix;
	return name + orNull;
}

/** Function names that may be written in any case get the one that is in the list of functions. Works on statements of any kind. */
export function normalizeFunctionNames(root: object, context: RewriteContext): void {
	const node = root as Partial<FunctionCall>;
	if (node.kind === "function" && node.name) {
		const definition = context.findFunction(node.name);
		if (definition?.anyCase && !definition.exactNames?.includes(node.name)) node.name = definition.name;
		const family = findAggregateFamily(node.name);
		if (family?.anyCase) node.name = family.name;
	}
	const isStorage = (root as { kind?: string }).kind === "storage";
	for (const [key, child] of Object.entries(root)) {
		// Engines can have the names of functions.
		if (child !== null && typeof child === "object" && !(isStorage && key === "engine")) normalizeFunctionNames(child, context);
	}
}

/** `legacy_column_name_of_tuple_literal` */
export function markLegacyTuples(query: Rewritable): void {
	rewrite(
		query,
		(node) => {
			if (node.kind === "literal" && node.value.type === "tuple") node.legacyTupleName = true;
			return node;
		},
		{ subqueries: true },
	);
}
