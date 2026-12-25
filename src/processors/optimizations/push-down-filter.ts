import { AggregateFunctionType } from "../../aggregates/index.ts";
import type { Header } from "../../common/block.ts";
import type { ActionNode, ActionsDag } from "../../interpreter/actions.ts";
import type { PlanStep } from "../plan.ts";
import {
	AggregatingStep,
	ArrayJoinStep,
	CreateSetAndFilterOnTheFlyStep,
	CreatingSetsStep,
	DelayedCreatingSetsStep,
	DistinctStep,
	ExpressionStep,
	FilledJoinStep,
	FilterStep,
	JoinStep,
	SortingStep,
	TotalsHavingStep,
	UnionStep,
} from "../steps/index.ts";
import type { Change } from "./first-pass.ts";
import { type SideFilter, takeConditions, takeJoinConditions } from "./push-down-actions.ts";

const namesOf = (header: Header): string[] => header.map(({ name }) => name);

/** Puts a filter in front of an input of a step. Its condition is the first output of the expressions. */
function addFilterBelow(step: PlanStep, position: number, { actions, removesFilter }: SideFilter): void {
	const filter = new FilterStep(step.inputs[position]!, actions, actions.outputs[0]!.name, removesFilter);
	step.inputs = step.inputs.map((input, i) => (i === position ? filter : input));
}

/** What is left of a filter after parts of it have been moved: just an expression if that was all. */
function restOf({ input, actions, filterColumn, removeFilter, description }: FilterStep): PlanStep {
	const node = actions.find(filterColumn);
	if (!node || node.constant) return new ExpressionStep(input, actions);
	return new FilterStep(input, actions, filterColumn, removeFilter, description);
}

/** Moves the parts of a filter that need only `available` columns below the step under it. */
function moveBelow(step: FilterStep, available: readonly string[], removesFilter = true): ReturnType<Change> {
	const child = step.input;
	const actions = takeConditions(step.actions, step.filterColumn, step.removeFilter, available, child.inputs[0]!.header);
	if (!actions) return undefined;
	addFilterBelow(child, 0, { actions, removesFilter });
	return { step: restOf(step), depth: 3 };
}

function usesOnlyCommonKeys(actions: ActionsDag, filterColumn: string, { groupingSets }: AggregatingStep): boolean {
	const names = new Set<string>();
	const visit = (node: ActionNode): void => {
		if (node.kind === "input") names.add(node.name);
		node.children.forEach(visit);
	};
	visit(actions.get(filterColumn));
	return groupingSets.every(({ usedKeys }) => [...names].every((name) => usedKeys.includes(name)));
}

function moveBelowJoin(step: FilterStep, child: JoinStep | FilledJoinStep): ReturnType<Change> {
	const { join } = child;
	if (join.kind === "full") return undefined;
	const { header } = child;
	const isFilled = child instanceof FilledJoinStep;
	const left = child.inputs[0]!.header;
	const right = child.inputs[child.inputs.length - 1]!.header;
	const find = (columns: Header, name: string): Header[number] | undefined => columns.find((column) => column.name === name);

	const leftToRight = new Map<string, Header[number]>();
	const rightToLeft = new Map<string, Header[number]>();
	const [clause] = join.clauses;
	if (join.clauses.length === 1 && clause && !isFilled) {
		clause.leftKeys.forEach((leftName, i) => {
			const rightName = clause.rightKeys[i]!;
			if (!find(header, leftName) || !find(header, rightName)) return;
			const [leftColumn, rightColumn] = [find(left, leftName)!, find(right, rightName)!];
			if (!leftColumn.type.equals(rightColumn.type)) return;
			leftToRight.set(leftName, rightColumn);
			rightToLeft.set(rightName, leftColumn);
		});
	}
	const unchanged = (columns: Header): string[] =>
		namesOf(columns).filter((name) => find(header, name)?.type.equals(find(columns, name)!.type));
	const toLeft = join.kind !== "right";
	const toRight = join.kind !== "left" && !isFilled && join.strictness !== "asof";
	const taken = takeJoinConditions(
		step.actions,
		step.filterColumn,
		step.removeFilter,
		{ header: left, available: toLeft ? unchanged(left) : [] },
		{ header: right, available: toRight ? unchanged(right) : [] },
		{ leftToRight, rightToLeft, available: [...(toLeft ? leftToRight.keys() : []), ...(toRight ? rightToLeft.keys() : [])] },
	);
	let depth = 0;
	if (taken.left) {
		addFilterBelow(child, 0, taken.left);
		depth += 3;
	}
	if (taken.right && !isFilled) {
		addFilterBelow(child, 1, taken.right);
		depth += 3;
	}
	return depth > 0 ? { step: restOf(step), depth } : undefined;
}

/** Moves a filter, or parts of it, as far down as possible, so that fewer rows reach the steps between. */
export const pushDownFilter: Change = (step) => {
	if (!(step instanceof FilterStep) || step.actions.hasStateful) return undefined;
	const child = step.input;
	const { actions, filterColumn } = step;

	if (child instanceof AggregatingStep) {
		if (child.groupingSets.length > 0 && !usesOnlyCommonKeys(actions, filterColumn, child)) return undefined;
		const { keys, aggregates } = child.params;
		const isNeeded = keys.includes(filterColumn) || aggregates.some((aggregate) => aggregate.arguments.includes(filterColumn));
		return moveBelow(step, keys, !isNeeded);
	}
	if (child instanceof CreatingSetsStep || child instanceof DelayedCreatingSetsStep) {
		const [main, ...sets] = child.inputs;
		step.input = main!;
		child.inputs = [step, ...sets];
		return { step: child, depth: 2 };
	}
	if (child instanceof TotalsHavingStep) {
		if (child.options.actions) return undefined;
		const keys = child.input.header.filter(({ type }) => !(type instanceof AggregateFunctionType));
		return moveBelow(step, namesOf(keys));
	}
	if (child instanceof ArrayJoinStep) {
		return moveBelow(
			step,
			namesOf(child.input.header).filter((name) => !child.columns.includes(name)),
		);
	}
	if (child instanceof DistinctStep) return moveBelow(step, namesOf(child.header));
	if (child instanceof JoinStep || child instanceof FilledJoinStep) return moveBelowJoin(step, child);
	if (child instanceof SortingStep) {
		return moveBelow(step, namesOf(child.header), !child.order.some(({ name }) => name === filterColumn));
	}
	if (child instanceof CreateSetAndFilterOnTheFlyStep) {
		return moveBelow(step, namesOf(child.header), !child.keyNames.includes(filterColumn));
	}
	if (child instanceof UnionStep) {
		const { inputs, maxThreads } = child;
		const copies = inputs.map((input, i) =>
			i === 0
				? new FilterStep(input, actions, filterColumn, step.removeFilter, step.description)
				: new FilterStep(input, actions.clone(), filterColumn, step.removeFilter),
		);
		return { step: new UnionStep(copies, maxThreads), depth: 3 };
	}
	return undefined;
};
