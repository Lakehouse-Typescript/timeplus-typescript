import type { Header } from "../../common/block.ts";
import { DbError } from "../../common/errors.ts";
import type { Settings } from "../../common/settings.ts";
import { ConcatStep, DelayStep } from "../../streaming/concat.ts";
import { FilterableSource, type PlanStep } from "../plan.ts";
import { ExpressionStep, FilterStep, SortingStep } from "../steps/index.ts";
import {
	type Change,
	convertOuterJoin,
	liftUpArrayJoin,
	liftUpFunctions,
	liftUpUnion,
	mergeExpressions,
	pushDownLimit,
	splitFilter,
} from "./first-pass.ts";
import { aggregateInOrder, distinctInOrder, readInOrder, readInWindowOrder } from "./in-order.ts";
import { pushDownFilter } from "./push-down-filter.ts";
import { removeRedundantSorting } from "./redundant-sorting.ts";

/** Tells if there are more columns than in `known`, but none with another name. */
function repeatsColumns(header: Header, known: Header): boolean {
	return header.length > known.length && header.every(({ name }) => known.some((column) => column.name === name));
}

/** Makes small changes to the tree from the leaves up, again and again until there is nothing left to do. */
function makeChanges(root: PlanStep, changes: readonly Change[], most: number): PlanStep {
	let count = 0;
	/** `levels` is the number of levels to look at from here on; 0 means all. */
	const visit = (start: PlanStep, levels: number): PlanStep => {
		let step = start;
		for (let left = levels; ; ) {
			if (left !== 1) {
				// What the inputs were cannot be told any more after they have changed.
				const known = step instanceof SortingStep ? step.output : undefined;
				const inputs = step.inputs.map((input) => visit(input, left > 0 ? left - 1 : 0));
				if (inputs.some((input, i) => input !== step.inputs[i])) {
					step.inputs = inputs;
					// Two steps that became one can give a column twice. Proton does not look at that in the step above.
					if (known && repeatsColumns(inputs[0]!.header, known.header)) step.keepOutput(known);
				}
			}
			let depth = 0;
			for (const change of changes) {
				if (most > 0 && count > most) {
					throw new DbError("TOO_MANY_QUERY_PLAN_OPTIMIZATIONS", `Too many optimizations applied to query plan. Current limit ${most}`);
				}
				const result = change(step);
				if (!result) continue;
				count++;
				step = result.step;
				depth = Math.max(depth, result.depth);
			}
			if (depth === 0) return step;
			left = depth;
		}
	};
	return visit(root, 0);
}

/** Steps that give all rows as they are, so that a filter above them is also one for the table below. */
const givesAllRows = (step: PlanStep): boolean =>
	step instanceof ExpressionStep || step instanceof SortingStep || step instanceof ConcatStep || step instanceof DelayStep;

/** Tells tables which conditions their rows have to meet later on. `above` are the steps from the root down to the table. */
function handOverFilters(source: FilterableSource, above: readonly PlanStep[]): void {
	for (let i = above.length - 1; i >= 0; i--) {
		const step = above[i]!;
		if (step instanceof FilterStep) source.addFilter(step.actions, step.filterColumn);
		else if (!givesAllRows(step)) break;
	}
}

/** Tells tables what the query says about their keys, in a plan that stays as it is. */
export function findKeyFilters(plan: PlanStep, above: readonly PlanStep[] = []): void {
	for (const input of plan.inputs) findKeyFilters(input, [...above, plan]);
	if (!(plan instanceof FilterableSource)) return;
	handOverFilters(plan, above);
	plan.filtersAreForKey = true;
}

/**
 * Makes a plan faster without changing what it gives. To be called once for each complete plan, before {@link PlanStep.prepare}.
 * The steps of the given plan are changed or used again.
 */
export function optimizePlan(plan: PlanStep, settings: Settings): PlanStep {
	let root = plan;
	const isOn = (...names: readonly string[]): boolean => names.every((name) => settings.bool(name));
	if (isOn("query_plan_remove_redundant_sorting")) removeRedundantSorting(root);
	if (isOn("query_plan_enable_optimizations")) {
		const changes = [liftUpArrayJoin, pushDownLimit, splitFilter, mergeExpressions];
		if (isOn("query_plan_filter_push_down")) changes.push(pushDownFilter);
		if (isOn("query_plan_convert_outer_join_to_inner_join")) changes.push(convertOuterJoin);
		changes.push(liftUpFunctions, liftUpUnion);
		root = makeChanges(root, changes, settings.number("query_plan_max_optimizations_to_apply"));
	}
	const sorting = isOn("optimize_read_in_order");
	// Proton does it while it makes the plan if the setting is off: only for ORDER BY of the same SELECT, and the step has no description then.
	const usesPlan = isOn("query_plan_read_in_order");
	const windows = isOn("optimize_read_in_window_order") && !(sorting && usesPlan);
	const aggregation = isOn("optimize_aggregation_in_order", "query_plan_aggregation_in_order");
	const distinct = isOn("optimize_distinct_in_order");
	const above: PlanStep[] = [];
	const visit = (step: PlanStep): void => {
		if (
			sorting &&
			(usesPlan || (step instanceof SortingStep && step.readsTable)) &&
			readInOrder(step, { isLate: usesPlan, usesPlan }) &&
			!usesPlan
		)
			step.description = "";
		if (windows) readInWindowOrder(step);
		if (aggregation) aggregateInOrder(step);
		if (distinct) distinctInOrder(step, above);
		above.push(step);
		step.inputs.forEach(visit);
		above.pop();
		if (step instanceof FilterableSource) handOverFilters(step, above);
	};
	visit(root);
	return root;
}
