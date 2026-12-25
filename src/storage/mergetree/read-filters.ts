import { findFunction } from "../../functions/function.ts";
import { type ActionNode, ActionsDag } from "../../interpreter/actions.ts";
import type { QueryContext } from "../../interpreter/context.ts";
import { columnName, type Expression } from "../../parser/index.ts";
import type { ReadFilter } from "./part-stream.ts";

/** Puts conditions of a query together, to choose with them what has to be read. */
class FilterBuilder {
	readonly #dag: ActionsDag;
	/** Columns of the table, and with `#expands` also all that the filters so far have made. */
	readonly #known = new Map<string, ActionNode>();
	readonly #expands: boolean;

	/** With `expands` columns that a filter before has computed stand for what they are, else they are columns like others. */
	constructor(context: QueryContext, expands: boolean) {
		this.#dag = new ActionsDag(context);
		this.#expands = expands;
	}

	/** Adds a filter. Returns its condition. */
	add({ actions, column }: ReadFilter): ActionNode {
		const dag = this.#dag;
		const copies = new Map<ActionNode, ActionNode>();
		const copy = (node: ActionNode): ActionNode => {
			let made = copies.get(node);
			if (made) return made;
			const children = node.children.map(copy);
			if (node.kind === "input") {
				made = this.#known.get(node.name) ?? dag.addInput(node.name, node.type, node.constant);
				this.#known.set(node.name, made);
			} else if (node.kind === "constant") made = dag.addConstant(node.name, node.type, node.constant!, node.deterministic);
			else if (node.kind === "alias") made = dag.addAlias(children[0]!, node.name);
			else if (node.kind === "array_join") made = dag.addArrayJoin(children[0]!, node.name);
			else made = dag.addFunction(node.function!, children, node.name);
			copies.set(node, made);
			return made;
		};
		const condition = copy(actions.get(column));
		if (this.#expands) for (const output of actions.outputs) this.#known.set(output.name, copy(output));
		return condition;
	}

	/** The graph whose only output says whether all conditions hold. */
	build(conditions: readonly ActionNode[]): ActionsDag | undefined {
		if (conditions.length === 0) return undefined;
		const dag = this.#dag.clone();
		const copies = conditions.map((condition) => dag.nodes[this.#dag.nodes.indexOf(condition)]!);
		dag.outputs = [copies.length === 1 ? copies[0]! : dag.addFunction(findFunction("and")!, copies)];
		dag.removeUnused();
		return dag;
	}
}

/** Names of the parts of `a AND b AND c`. */
function conjuncts(expression: Expression, names = new Set<string>()): Set<string> {
	if (expression.kind === "function" && expression.name === "and") for (const part of expression.args) conjuncts(part, names);
	else names.add(columnName(expression));
	return names;
}

/** Finds the filters of the query itself. Those of queries around it can say the same once more, but they come later. */
function ownFilters(filters: readonly ReadFilter[], where: Expression | undefined): Set<ReadFilter> {
	const own = new Set<ReadFilter>();
	const missing = where ? conjuncts(where) : new Set<string>();
	for (const filter of filters) {
		if (missing.size === 0) break;
		const { actions, column } = filter;
		const { function: call, children } = actions.get(column);
		const names = call?.name === "and" ? children.map(({ name }) => name) : [column];
		const isAll = column === columnName(where!);
		if (!isAll && !names.every((name) => missing.has(name))) continue;
		own.add(filter);
		if (isAll) break;
		for (const name of names) missing.delete(name);
	}
	return own;
}

export interface ReadConditions {
	/** All that is known about the rows that are wanted. */
	readonly all?: ActionsDag | undefined;
	/** What the query itself says in `WHERE` and `PREWHERE`, in this order. */
	readonly own?: ActionsDag | undefined;
}

export interface ReadFilters {
	/** Those that the table applies itself. */
	readonly before: readonly ReadFilter[];
	/** Those of later steps. Queries around the one that reads the table can have added some of them. */
	readonly after: readonly ReadFilter[];
	/** The one of `additional_table_filters`, which is among those of later steps. */
	readonly additional?: ReadFilter | undefined;
	/** The condition of the query that reads the table. */
	readonly where: Expression | undefined;
	/** The primary key is used for all filters, and not just for what the query says. */
	readonly usesAll: boolean;
	/** Later steps do not matter for other indexes than the primary key. */
	readonly laterAreForKey: boolean;
}

/** Collects what filters say. */
export function conditionsOf(filters: ReadFilters, context: QueryContext): ReadConditions {
	const { before, after, additional, where, usesAll, laterAreForKey } = filters;
	const plain = new FilterBuilder(context, false);
	const all = plain.build((laterAreForKey ? before : [...before, ...after]).map((filter) => plain.add(filter)));
	if (usesAll) return { all, own: all };
	const builder = new FilterBuilder(context, true);
	const early = before.map((filter) => builder.add(filter));
	const late = after.map((filter) => builder.add(filter));
	const isOwn = ownFilters(after, where);
	const own = late.filter((_, i) => isOwn.has(after[i]!));
	return { all, own: builder.build([...own, ...early.toReversed(), ...(additional ? [builder.add(additional)] : [])]) };
}
