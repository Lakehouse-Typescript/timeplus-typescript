import { DbError } from "../common/errors.ts";
import { optimizePlan } from "../processors/optimizations/index.ts";
import type { PlanStep } from "../processors/plan.ts";
import { type PlanRun, runPlan } from "../processors/run.ts";
import { CreatingSetStep, CreatingSetsStep, DelayedCreatingSetsStep } from "../processors/steps/index.ts";
import type { QueryContext } from "./context.ts";

/** Lets the steps find out what they have to read. */
export async function prepareSteps(step: PlanStep, context: QueryContext): Promise<void> {
	for (const input of step.inputs) await prepareSteps(input, context);
	await step.prepare?.(context);
}

/** Puts the subqueries that fill sets in front of the query. Sets that an index has filled in the meantime need none. */
async function addSets(step: PlanStep, context: QueryContext): Promise<PlanStep> {
	const inputs: PlanStep[] = [];
	for (const input of step.inputs) inputs.push(await addSets(input, context));
	step.inputs = inputs;
	if (!(step instanceof DelayedCreatingSetsStep)) return step;
	const steps: PlanStep[] = [];
	for (const set of step.sets) {
		const plan = set.plan();
		if (!plan) continue;
		if (plan.streaming) throw new DbError("NOT_IMPLEMENTED", "Building set for subquery in streaming mode is not supported");
		steps.push(new CreatingSetStep(await completePlan(plan, context), set.target));
	}
	return new CreatingSetsStep([inputs[0]!, ...steps]);
}

/** Makes a plan ready to run, or to be shown by `EXPLAIN PIPELINE`. */
export async function completePlan(step: PlanStep, context: QueryContext): Promise<PlanStep> {
	const plan = optimizePlan(step, context.settings);
	await prepareSteps(plan, context);
	return addSets(plan, context);
}

/** Starts a query from its plan. With `limitResult` settings such as `max_result_rows` count. */
export async function startPlan(step: PlanStep, context: QueryContext, limitResult = false): Promise<PlanRun> {
	return runPlan(await completePlan(step, context), context, limitResult);
}
