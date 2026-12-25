import { aggregateProperties } from "../../aggregates/index.ts";
import type { PlanStep } from "../plan.ts";
import {
	AggregatingStep,
	ExpressionStep,
	FillingStep,
	FilterStep,
	JoinStep,
	LimitByStep,
	LimitStep,
	SortingStep,
	TransformStep,
	WindowStep,
} from "../steps/index.ts";

/** The result of these steps depends on the order of their input, or they make an order of their own. */
function affectsOrder(step: PlanStep): boolean {
	return (
		step instanceof LimitStep ||
		step instanceof LimitByStep ||
		step instanceof FillingStep ||
		step instanceof SortingStep ||
		step instanceof AggregatingStep
	);
}

/** True if the order of the rows that reach the step makes no difference. */
function ignoresOrder(step: PlanStep): boolean {
	if (step instanceof SortingStep) return step.kind === "full";
	if (!(step instanceof AggregatingStep) || step.inOrder) return false;
	return !step.params.aggregates.some((aggregate) => aggregateProperties(aggregate.function.name)?.dependsOnOrder);
}

/** True if none of the steps between a sort and the step that ignores the order looks at it. `path` starts next to the sort. */
function canPass(path: readonly PlanStep[]): boolean {
	for (const step of path) {
		if (step instanceof ExpressionStep || step instanceof FilterStep) {
			if (step.actions.hasStateful) return false;
		} else if (!(step instanceof TransformStep) || !step.traits.sorting) break;
	}
	return !path.some(
		(step) => step instanceof WindowStep || (step instanceof JoinStep && step.options.algorithm === "FullSortingMergeJoin"),
	);
}

/** Takes away sorts whose order gets lost, as that of a subquery whose rows are sorted or grouped again. */
export function removeRedundantSorting(root: PlanStep): void {
	/** Steps above the current one. */
	const path: PlanStep[] = [];
	/** Positions in {@link path} of steps that {@link affectsOrder}. */
	const affecting: number[] = [];
	const visit = (step: PlanStep): void => {
		const isAffecting = affectsOrder(step);
		if (isAffecting) affecting.push(path.length);
		path.push(step);
		for (let i = 0; i < step.inputs.length; i++) {
			const last = affecting[affecting.length - 1];
			while (last !== undefined && ignoresOrder(path[last]!) && canPass(path.slice(last + 1).reverse())) {
				const child = step.inputs[i]!;
				if (!(child instanceof SortingStep)) break;
				step.inputs = step.inputs.map((input) => (input === child ? child.input : input));
			}
			visit(step.inputs[i]!);
		}
		path.pop();
		if (isAffecting) affecting.pop();
	};
	visit(root);
}
