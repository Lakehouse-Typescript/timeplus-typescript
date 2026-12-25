import type { Settings } from "../common/settings.ts";
import { optimizePlan } from "../processors/optimizations/index.ts";
import type { PlanStep } from "../processors/plan.ts";
import { type PlanRun, runPlan } from "../processors/run.ts";
import { CreatingSetStep, CreatingSetsStep, DelayedCreatingSetsStep } from "../processors/steps/index.ts";
import type { QueryContext } from "./context.ts";

/** Changes all steps of a tree from the leaves up. */
function mapSteps(step: PlanStep, change: (step: PlanStep) => PlanStep): PlanStep {
	step.inputs = step.inputs.map((input) => mapSteps(input, change));
	return change(step);
}

/** Puts the subqueries that fill sets in front of the query. Sets that an index has filled in the meantime need none. */
function addSets(step: PlanStep, settings: Settings): PlanStep {
	if (!(step instanceof DelayedCreatingSetsStep)) return step;
	const steps: PlanStep[] = [];
	for (const set of step.sets) {
		const plan = set.plan();
		if (plan) steps.push(new CreatingSetStep(optimized(plan, settings), set.target));
	}
	return steps.length > 0 ? new CreatingSetsStep([step.inputs[0]!, ...steps]) : step.inputs[0]!;
}

function optimized(plan: PlanStep, settings: Settings): PlanStep {
	return mapSteps(optimizePlan(plan, settings), (step) => addSets(step, settings));
}

async function prepareSteps(step: PlanStep, context: QueryContext): Promise<void> {
	for (const input of step.inputs) await prepareSteps(input, context);
	await step.prepare?.(context);
}

/** Makes a plan ready to run, or to be shown by `EXPLAIN PIPELINE`. */
export async function completePlan(step: PlanStep, context: QueryContext): Promise<PlanStep> {
	const complete = optimized(step, context.settings);
	await prepareSteps(complete, context);
	return complete;
}

/** Starts a query from its plan. */
export async function startPlan(step: PlanStep, context: QueryContext): Promise<PlanRun> {
	return runPlan(await completePlan(step, context), context);
}
