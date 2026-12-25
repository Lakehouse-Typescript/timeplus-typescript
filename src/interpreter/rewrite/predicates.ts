import {
	cloneNode,
	type Expression,
	type FunctionCall,
	type SelectQuery,
	type SelectUnion,
	type TableExpression,
} from "../../parser/index.ts";
import type { TableColumns } from "../tables.ts";
import { call } from "../tree.ts";
import { isAggregateCall, isWindowCall } from "./collect.ts";
import type { RewriteContext } from "./context.ts";
import { splitConjunction } from "./joins.ts";
import { chooseTable, hasColumn, setShortName, shortenName } from "./names.ts";
import { rewriteAsSubquery } from "./streaming.ts";
import { aliasOf, nameOf, visitChildren, visitTable } from "./walk.ts";
import { takesQuery } from "./with.ts";

/** Moving conditions to where they leave less work: between `HAVING` and `WHERE`, and into subqueries. */

/** What a condition is made of. */
interface Contents {
	hasArrayJoin: boolean;
	hasAggregate: boolean;
	hasWindowFunction: boolean;
	isStateful: boolean;
	isDeterministic: boolean;
	/** A function of `window_start` or `window_end`. */
	hasWindowBound: boolean;
	/** Positions of the tables whose columns are used. */
	readonly tables: Set<number>;
}

const windowBounds = ["window_start", "window_end"];

function hasWindowBound(node: Expression): boolean {
	return node.kind === "function" ? node.args.some(hasWindowBound) : node.kind === "identifier" && windowBounds.includes(nameOf(node));
}

function contentsOf(root: Expression, tables: readonly TableColumns[], context: RewriteContext): Contents {
	const contents: Contents = {
		hasArrayJoin: false,
		hasAggregate: false,
		hasWindowFunction: false,
		isStateful: false,
		isDeterministic: true,
		hasWindowBound: false,
		tables: new Set(),
	};
	const visitFunction = (node: FunctionCall): void => {
		if (node.name === "array_join") contents.hasArrayJoin = true;
		else if (isAggregateCall(node, context)) contents.hasAggregate = true;
		else if (isWindowCall(node)) contents.hasWindowFunction = true;
		else {
			const found = context.findFunction(node.name);
			if (found?.name === "emit_version") {
				contents.hasAggregate = true;
				return;
			}
			if (found?.stateful) contents.isStateful = true;
			if (found?.deterministicInQuery === false) contents.isDeterministic = false;
			if (hasWindowBound(node)) contents.hasWindowBound = true;
		}
	};
	const visit = (node: Expression): Expression => {
		if (node.kind === "subquery") return node;
		if (node.kind === "function") visitFunction(node);
		else if (node.kind === "identifier") {
			const position =
				node.parts.length === 1 ? tables.findIndex((table) => hasColumn(table, node.parts[0]!)) : (chooseTable(node, tables) ?? -1);
			if (position >= 0) contents.tables.add(position);
		}
		visitChildren(node, { expression: visit });
		return node;
	};
	visit(root);
	return contents;
}

function joinConditions(conditions: readonly Expression[]): Expression | undefined {
	return conditions.length ? conditions.reduce((left, right) => call("and", left, right)) : undefined;
}

function setCondition(select: SelectQuery, clause: "where" | "having", condition: Expression | undefined): void {
	if (condition) select[clause] = condition;
	else delete select[clause];
}

/** These windows get their bounds only when rows are aggregated. */
function hasLateBounds({ from }: SelectQuery): boolean {
	const [first] = from ?? [];
	const name = first?.kind === "table" ? first.table.func?.name : undefined;
	return name === "hop" || name === "session";
}

function moveWhereToHaving(select: SelectQuery, context: RewriteContext): void {
	if (!hasLateBounds(select)) return;
	const parts = splitConjunction(select.where!);
	const moved = parts.filter((node) => contentsOf(node, [], context).hasWindowBound);
	if (!moved.length) return;
	select.having = joinConditions([...(select.having ? [select.having] : []), joinConditions(moved)!])!;
	const left = parts.filter((node) => !moved.includes(node));
	setCondition(select, "where", joinConditions(left));
}

/** Conditions without aggregate functions can be checked before the aggregation. */
function moveHavingToWhere(select: SelectQuery, context: RewriteContext): void {
	const moved: Expression[] = [];
	const left: Expression[] = [];
	for (const node of splitConjunction(select.having!)) {
		const contents = contentsOf(node, [], context);
		if (contents.isStateful || contents.hasWindowFunction || (contents.hasWindowBound && hasLateBounds(select))) return;
		(contents.hasAggregate ? left : moved).push(node);
	}
	setCondition(select, "having", joinConditions(left));
	if (moved.length) select.where = joinConditions([...(select.where ? [select.where] : []), joinConditions(moved)!])!;
}

/** The parts of the conditions that concern only one table, by table, or nothing if none can be moved. */
function conditionsByTable(select: SelectQuery, tables: readonly TableColumns[], context: RewriteContext): Expression[][] | undefined {
	const result: Expression[][] = tables.map(() => []);
	for (const node of [select.where, select.prewhere].flatMap((condition) => (condition ? splitConjunction(condition) : []))) {
		const contents = contentsOf(node, tables, context);
		if (contents.isStateful || !contents.isDeterministic || contents.hasWindowFunction) return undefined;
		if (contents.hasWindowBound || contents.hasArrayJoin) continue;
		if (contents.tables.size === 1) result[[...contents.tables][0]!]!.push(node);
		else if (contents.tables.size === 0) for (const list of result) list.push(node);
	}
	return result;
}

export interface PushDownOptions {
	readonly tables: readonly TableColumns[];
	/** Names of the columns that one of the {@link otherQueries} gives. The query must not be changed. */
	resultNames(query: SelectQuery): readonly string[];
	/** A copy of the query of the view that an argument of a table function names; nothing if it is not a view. */
	viewQuery?(table: Expression): SelectUnion | undefined;
	/** The first table is the query of a call, such as `view(SELECT …)` or that of a view with parameters. It stays as it is. */
	readonly startsWithCall?: boolean;
}

export interface PushedDown {
	/** A table is different now, so its columns have to be found out again. */
	readonly changed: boolean;
	/** The query or view inside of the table function that is the first table, with the conditions in it. */
	readonly proxyQuery?: SelectUnion | undefined;
}

/** A copy in which every expression has an alias, so that conditions can name it. */
function withAliases(select: SelectQuery): SelectQuery {
	const copy = cloneNode(select);
	let count = 0;
	for (const node of copy.select) {
		if (["asterisk", "qualified_asterisk", "columns", "identifier"].includes(node.kind) || aliasOf(node)) continue;
		node.alias = `--predicate_optimizer_${count++}`;
	}
	return copy;
}

/**
 * The queries of unions in `FROM` whose columns may have other names than the union has, which takes those of its first query.
 * {@link pushPredicatesDown} asks for the names of their columns.
 */
export function otherQueries(select: SelectQuery, options: Pick<PushDownOptions, "viewQuery">): SelectQuery[] {
	const found: SelectQuery[] = [];
	const visit = ({ queries }: SelectUnion): void => {
		queries.forEach((query, i) => {
			if (query.kind === "union") visit(query);
			else if (i > 0) found.push(withAliases(query));
		});
	};
	for (const element of select.from ?? []) {
		if (element.kind !== "table") continue;
		const { subquery, func } = element.table;
		const inner = subquery?.query ?? (func && takesQuery(func.name) ? proxyQueryOf(func, options) : undefined);
		if (inner) visit(inner);
	}
	return found;
}

/** Puts conditions on one table into its subquery. */
class PushDown {
	readonly #conditions: readonly Expression[];
	readonly #table: TableColumns;
	readonly #options: PushDownOptions;
	readonly #context: RewriteContext;
	changed = false;

	constructor(conditions: readonly Expression[], table: TableColumns, options: PushDownOptions, context: RewriteContext) {
		this.#conditions = conditions;
		this.#table = table;
		this.#options = options;
		this.#context = context;
	}

	intoUnion({ queries }: SelectUnion): void {
		queries.forEach((query, i) => {
			if (query.kind === "union") this.intoUnion(query);
			else if (i > 0) this.#intoOther(query);
			else if (this.#into(query, this.#names)) this.changed = true;
		});
	}

	get #names(): string[] {
		return this.#table.columns.map(({ name }) => name);
	}

	/** The columns of all queries but the first can have other names. */
	#intoOther(select: SelectQuery): void {
		const copy = withAliases(select);
		if (!this.#into(copy, this.#options.resultNames(copy))) return;
		this.changed = true;
		select.select = copy.select;
		setCondition(select, "having", copy.having);
	}

	#accepts(select: SelectQuery): boolean {
		const { settings } = this.#context;
		const [first] = select.from ?? [];
		if (first?.kind === "table" && first.table.final && !settings.bool("enable_optimize_predicate_expression_to_final_subquery"))
			return false;
		if (select.with && !settings.bool("allow_push_predicate_when_subquery_contains_with")) return false;
		if (select.orderBy?.some(({ withFill }) => withFill) || select.limitBy || select.limit) return false;
		return !select.select.some((node) => {
			const { isStateful, hasWindowFunction } = contentsOf(node, [], this.#context);
			return isStateful || hasWindowFunction;
		});
	}

	/** Goes to `HAVING`; when the subquery is rewritten, what can be moves on to `WHERE`. */
	#into(select: SelectQuery, innerNames: readonly string[]): boolean {
		if (!this.#accepts(select)) return false;
		const outerNames = this.#names;
		for (const condition of this.#conditions) {
			const rename = (node: Expression): Expression => {
				if (node.kind !== "subquery") visitChildren(node, { expression: rename });
				delete node.alias;
				if (node.kind !== "identifier") return node;
				shortenName(node, this.#table.table);
				// Parameters of lambdas are no columns.
				const position = outerNames.indexOf(nameOf(node));
				if (position < 0) return node;
				setShortName(node, innerNames[position]!);
				return node;
			};
			const moved = rename(cloneNode(condition));
			select.having = select.having ? call("and", moved, select.having) : moved;
		}
		return true;
	}
}

/** The query that a table function such as `tumble` reads, or that of a view. */
function proxyQueryOf(func: FunctionCall, options: Pick<PushDownOptions, "viewQuery">): SelectUnion | undefined {
	for (let node: Expression | undefined = func.args[0]; node; node = node.args[0]) {
		if (node.kind === "subquery") return node.query;
		if (node.kind !== "function") return options.viewQuery?.(node);
	}
	return undefined;
}

/** Moves conditions into the subqueries of `FROM`, and those of `HAVING` that need no aggregation to `WHERE`. */
export function pushPredicatesDown(select: SelectQuery, options: PushDownOptions, context: RewriteContext): PushedDown {
	const nothing: PushedDown = { changed: false };
	if (!context.settings.bool("enable_optimize_predicate_expression")) return nothing;
	if (select.where) moveWhereToHaving(select, context);
	const hasSubtotals = select.withCube || select.withRollup || select.withTotals || select.groupingSets;
	if (select.having && !hasSubtotals) moveHavingToWhere(select, context);

	const elements = select.from ?? [];
	if (!elements.length || (!select.where && !select.prewhere)) return nothing;
	if (elements.some(({ kind }) => kind === "array_join")) return nothing;
	const conditions = conditionsByTable(select, options.tables, context);
	if (!conditions?.length) return nothing;

	let changed = false;
	let proxyQuery: SelectUnion | undefined;
	const pushInto = (table: TableExpression, on: Expression | undefined, position: number): void => {
		const list = conditions[position]!;
		if (!list.length || (position === 0 && options.startsWithCall)) return;
		const down = new PushDown(list, options.tables[position]!, options, context);
		if (!table.func) {
			const enter = (node: Expression): Expression => {
				if (node.kind === "union") down.intoUnion(node);
				else visitChildren(node, { expression: enter });
				return node;
			};
			visitTable(table, enter);
			if (on) enter(on);
			changed ||= down.changed;
			return;
		}
		if (!takesQuery(table.func.name) || table.func.name === "changelog") return;
		const inner = proxyQueryOf(table.func, options);
		if (!inner) return;
		if (position === 0) {
			down.intoUnion(inner);
			if (down.changed) proxyQuery = inner;
		} else {
			down.intoUnion(rewriteAsSubquery(table)!.query);
			changed = true;
		}
	};
	// The columns of the side that is filled up with defaults must not be looked at before the join.
	for (let position = elements.length - 1; position >= 0; position--) {
		const element = elements[position]!;
		if (element.kind !== "table") continue;
		const { join, table } = element;
		if (join?.type === "left") continue;
		if (join && (join.type === "full" || join.strictness === "asof" || join.strictness === "anti")) break;
		pushInto(table, join?.on, position);
		if (join?.type === "right") break;
	}
	return { changed, proxyQuery };
}
