import { findFunction } from "../../functions/function.ts";
import { type ActionNode, ActionsDag } from "../../interpreter/actions.ts";
import type { QueryContext } from "../../interpreter/context.ts";
import { columnName, type Expression } from "../../parser/index.ts";
import type { ReadFilter } from "./part-stream.ts";

/** Puts conditions of a query together, to choose with them what has to be read. */
class FilterBuilder {
	readonly #dag: ActionsDag;
	/** Columns of the table, and all that the filters so far have made. */
	readonly #known = new Map<string, ActionNode>();

	constructor(context: QueryContext) {
		this.#dag = new ActionsDag(context);
	}

	/** Adds a filter. It can use columns that the filters before it have computed. Returns its condition. */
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
		for (const output of actions.outputs) this.#known.set(output.name, copy(output));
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

export interface ReadConditions {
	/** All that is known about the rows that are wanted. */
	readonly all?: ActionsDag | undefined;
	/** What the query itself says in `WHERE` and `PREWHERE`, in this order. */
	readonly own?: ActionsDag | undefined;
}

/**
 * Collects what filters say. `before` are those that the table applies itself, `after` those of later steps. Queries around the one that
 * reads the table can have added some of the latter; only with `usesAll` the primary key is used for them too.
 */
export function conditionsOf(
	before: readonly ReadFilter[],
	after: readonly ReadFilter[],
	where: Expression | undefined,
	usesAll: boolean,
	context: QueryContext,
): ReadConditions {
	const builder = new FilterBuilder(context);
	const early = before.map((filter) => builder.add(filter));
	const wanted = where ? conjuncts(where).add(columnName(where)) : new Set<string>();
	const isOwn = ({ actions, column }: ReadFilter): boolean => {
		if (usesAll || wanted.has(column)) return true;
		const { function: call, children } = actions.get(column);
		return call?.name === "and" && children.every(({ name }) => wanted.has(name));
	};
	const late = after.map((filter) => builder.add(filter));
	const own = late.filter((_, i) => isOwn(after[i]!));
	return { all: builder.build([...early, ...late]), own: builder.build([...own, ...early.toReversed()]) };
}
