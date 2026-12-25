import { type ActionNode, ActionsDag } from "../../interpreter/actions.ts";
import { StreamingLimitStep } from "../../streaming/order.ts";
import type { PlanOutput, PlanStep } from "../plan.ts";
import {
	ArrayJoinStep,
	ExpressionStep,
	FilterStep,
	JoinStep,
	LimitStep,
	SortingStep,
	TotalsHavingStep,
	TransformStep,
	UnionStep,
} from "../steps/index.ts";
import { dropsDefaults } from "./push-down-actions.ts";

/**
 * A change of a plan at one step. It gives the step that stands there afterwards, and how many levels from there on are to be looked
 * at again; nothing if there is nothing to do.
 */
export type Change = (step: PlanStep) => { readonly step: PlanStep; readonly depth: number } | undefined;

/** Computes what does not need the arrays before `ARRAY JOIN` multiplies the rows. */
export const liftUpArrayJoin: Change = (step) => {
	if (!(step instanceof ExpressionStep || step instanceof FilterStep) || !(step.input instanceof ArrayJoinStep)) return undefined;
	const join = step.input;
	const { actions, description } = step;
	const joined = new Set(join.columns);
	const independent = new Set<ActionNode>();
	const visited = new Set<ActionNode>();
	const visit = (node: ActionNode): void => {
		if (visited.has(node)) return;
		visited.add(node);
		node.children.forEach(visit);
		if (node.kind === "input" && joined.has(node.name)) return;
		if (node.children.every((child) => independent.has(child))) independent.add(node);
	};
	actions.nodes.forEach(visit);
	const [before, after] = actions.split(independent);
	if (before.isTrivial) return undefined;
	join.input = new ExpressionStep(join.input, before, description);
	const rest = `${description} [split]`;
	if (step instanceof ExpressionStep) return { step: new ExpressionStep(join, after, rest), depth: 3 };
	return { step: new FilterStep(join, after, step.filterColumn, step.removeFilter, rest), depth: 3 };
};

function sameProperties(a: PlanOutput, b: PlanOutput): boolean {
	const distinct = (output: PlanOutput): string => JSON.stringify([...(output.distinct ?? [])].sort());
	const order = ({ sorted }: PlanOutput): string =>
		sorted
			? sorted.scope + JSON.stringify(sorted.columns.map(({ name, direction, nullsDirection }) => [name, direction, nullsDirection]))
			: "";
	return distinct(a) === distinct(b) && Boolean(a.singleStream) === Boolean(b.singleStream) && order(a) === order(b);
}

/** Lets sorts give no more rows than a limit above them lets through, and moves limits below steps that keep the number of rows. */
export const pushDownLimit: Change = (step) => {
	if (!(step instanceof LimitStep || step instanceof StreamingLimitStep) || step.withTies) return undefined;
	const child = step.input;
	if (!(child instanceof TransformStep)) return undefined;
	const limit = step.limit + step.offset;
	if (child instanceof SortingStep && limit !== 0 && limit < 2 ** 64) {
		for (let sorting: PlanStep = child; sorting instanceof SortingStep; sorting = sorting.input) sorting.updateLimit(limit);
		return undefined;
	}
	if (child instanceof TotalsHavingStep || !child.traits.rows) return undefined;
	if (child.output.sorted && !child.traits.sorting) return undefined;
	if (!sameProperties(step.output, child.output)) return undefined;
	step.input = child.input;
	child.input = step;
	return { step: child, depth: 2 };
};

/** Leaves in a filter only what its condition needs. The rest is computed for the rows that stay. */
export const splitFilter: Change = (step) => {
	if (!(step instanceof FilterStep) || step.actions.hasStateful) return undefined;
	const { actions, filterColumn, description } = step;
	const [before, after] = actions.split(new Set([actions.get(filterColumn)]));
	if (after.isTrivial) return undefined;
	const removes = step.removeFilter && dropOutput(after, filterColumn);
	const filter = new FilterStep(step.input, before, filterColumn, removes, `(${description})[split]`);
	return { step: new ExpressionStep(filter, after, description), depth: 2 };
};

/** Leaves an output out. Tells if the input of the same name is not needed any more either. */
function dropOutput(actions: ActionsDag, name: string): boolean {
	const node = actions.get(name);
	actions.outputs.splice(actions.outputs.indexOf(node), 1);
	if (!actions.inputs.includes(node) || actions.outputs.includes(node)) return false;
	if (actions.nodes.some(({ children }) => children.includes(node))) return false;
	actions.nodes = actions.nodes.filter((other) => other !== node);
	actions.inputs = actions.inputs.filter((other) => other !== node);
	return true;
}

/** Makes one step out of two that compute columns. */
export const mergeExpressions: Change = (step) => {
	if (!(step instanceof ExpressionStep || step instanceof FilterStep) || !(step.input instanceof ExpressionStep)) return undefined;
	const child = step.input;
	if (child.actions.hasArrayJoin && step.actions.hasStateful) return undefined;
	if (step instanceof FilterStep && child.actions.hasStateful && child.input.output.shuffledBy?.kind === "substream") return undefined;
	const actions = ActionsDag.merge(child.actions, step.actions);
	actions.removeUnused();
	const description = `(${step.description} + ${child.description})`;
	const merged =
		step instanceof ExpressionStep
			? new ExpressionStep(child.input, actions, description)
			: new FilterStep(child.input, actions, step.filterColumn, step.removeFilter, description);
	return { step: merged, depth: 1 };
};

/** Outer joins are inner ones if a filter drops all rows without a match anyway. */
export const convertOuterJoin: Change = (step) => {
	if (!(step instanceof FilterStep) || !(step.input instanceof JoinStep)) return undefined;
	const joining = step.input;
	const { join } = joining;
	const { algorithm } = joining.options;
	if (algorithm !== "HashJoin" && algorithm !== "FullSortingMergeJoin") return undefined;
	if (join.strictness === "asof" || join.useNulls || !["left", "right", "full"].includes(join.kind)) return undefined;
	const [left, right] = joining.inputs as [PlanStep, PlanStep];
	if (join.kind !== "left" && !dropsDefaults(step.actions, step.filterColumn, left.header)) return undefined;
	if (join.kind !== "right" && !dropsDefaults(step.actions, step.filterColumn, right.header)) return undefined;
	joining.replaceJoin({ ...join, kind: "inner" });
	return { step, depth: 1 };
};

/** Computes only after a sort what the sort does not need. */
export const liftUpFunctions: Change = (step) => {
	if (!(step instanceof SortingStep) || !(step.input instanceof ExpressionStep)) return undefined;
	const child = step.input;
	const { actions, description } = child;
	const needed = new Set<ActionNode>();
	for (const { name } of step.order) {
		const node = actions.get(name);
		needed.add(node);
		// Sorting makes a full column of a constant, so all that expects the constant has to come before.
		if (node.constant) for (const other of actions.nodes) if (other.children.includes(node)) needed.add(other);
	}
	const [before, after] = actions.split(needed);
	if (after.isTrivial) return undefined;
	step.input = new ExpressionStep(child.input, before, description);
	return { step: new ExpressionStep(step, after, `${description} [lifted up part]`), depth: 3 };
};

/** Gives each input of a union its own copy of an expression, so that each can be optimized. */
export const liftUpUnion: Change = (step) => {
	if (!(step instanceof ExpressionStep) || !(step.input instanceof UnionStep)) return undefined;
	const { inputs, maxThreads } = step.input;
	const copies = inputs.map((input, i) =>
		i === 0 ? new ExpressionStep(input, step.actions, step.description) : new ExpressionStep(input, step.actions.clone()),
	);
	return { step: new UnionStep(copies, maxThreads), depth: 3 };
};
