import { type ActionNode, ActionsDag } from "../../interpreter/actions.ts";
import type { SortColumn, SortDescription } from "../descriptions.ts";
import { FilterableSource, type PlanStep } from "../plan.ts";
import {
	AggregatingStep,
	ArrayJoinStep,
	DistinctStep,
	ExpressionStep,
	FilterStep,
	SortingStep,
	TransformStep,
	UnionStep,
	WindowStep,
} from "../steps/index.ts";
import { type Match, matchNodes } from "./match.ts";
import { conditionsOf } from "./push-down-actions.ts";

type SortingKey = NonNullable<FilterableSource["sortingKey"]>;

/** A table that rows come from through steps that keep their order, and all that is computed on the way. */
interface Reading {
	readonly source: FilterableSource;
	readonly key: SortingKey;
	/** Absent if no step computes anything. */
	readonly actions: ActionsDag | undefined;
	/** Nodes that have one value in all rows, as `x` has after `WHERE x = 1`. */
	readonly fixed: Set<ActionNode>;
	/** False if some steps may drop rows, so that a limit cannot be handed down. */
	readonly keepsRows: boolean;
}

function findSource(step: PlanStep): FilterableSource | undefined {
	if (step instanceof FilterableSource) {
		const isPlain = step.sortingKey && step.sortingKey.names.length > 0 && !step.inputOrder;
		return isPlain ? step : undefined;
	}
	const passes =
		step instanceof ExpressionStep ||
		step instanceof FilterStep ||
		step instanceof ArrayJoinStep ||
		(step instanceof DistinctStep && step.preliminary);
	return passes ? findSource(step.inputs[0]!) : undefined;
}

/** Adds what `condition` compares with a constant. */
function addFixed(condition: ActionNode, fixed: Set<ActionNode>): void {
	for (const { kind, function: call, children } of conditionsOf(condition)) {
		if (kind !== "function" || call!.name !== "equals") continue;
		const varying = children.filter((child) => !child.constant);
		if (varying.length !== 1) continue;
		let node = varying[0]!;
		fixed.add(node);
		while (node.kind === "function" && node.children.length === 1 && node.function!.injective) {
			node = node.children[0]!;
			fixed.add(node);
		}
	}
}

/** Adds all nodes that are computed only from constants and nodes that are fixed already. */
function addComputed(actions: ActionsDag, fixed: Set<ActionNode>): void {
	const visited = new Set<ActionNode>();
	const visit = (node: ActionNode): void => {
		if (visited.has(node)) return;
		visited.add(node);
		node.children.forEach(visit);
		if (node.constant || node.kind === "input" || node.kind === "array_join" || node.kind === "constant") return;
		if (node.kind === "function" && node.function!.deterministicInQuery === false) return;
		if (node.children.every((child) => child.constant || fixed.has(child))) fixed.add(node);
	};
	actions.nodes.forEach(visit);
}

function readingBelow(step: PlanStep): Reading | undefined {
	const source = findSource(step);
	if (!source) return undefined;
	let actions: ActionsDag | undefined;
	let keepsRows = true;
	const fixed = new Set<ActionNode>();
	const append = (next: ActionsDag): void => {
		if (actions) actions.append(next);
		else actions = next.clone();
	};
	const filter = (next: ActionsDag, column: string): void => {
		keepsRows = false;
		append(next);
		const condition = actions!.find(column);
		if (condition) addFixed(condition, fixed);
	};
	const visit = (current: PlanStep): void => {
		if (current === source) {
			if (source.ownFilter) filter(source.ownFilter.actions, source.ownFilter.column);
			return;
		}
		visit(current.inputs[0]!);
		if (current instanceof ExpressionStep) {
			if (current.actions.hasArrayJoin) keepsRows = false;
			append(current.actions);
		} else if (current instanceof FilterStep) filter(current.actions, current.filterColumn);
		else if (current instanceof ArrayJoinStep) {
			if (!current.left) keepsRows = false;
			actions ??= new ActionsDag(source.sortingKey!.actions.context, source.header);
			actions.outputs = actions.outputs.filter(({ name }) => !current.columns.includes(name));
		}
	};
	visit(step);
	if (actions && fixed.size > 0) addComputed(actions, fixed);
	return { source, key: source.sortingKey!, actions, fixed, keepsRows };
}

/** Nodes of the sorting key, what they match, and which of them have one value in all rows that are left. */
function matchKey({ actions, key, fixed }: Reading): { matches: Map<ActionNode, Match | undefined>; fixedKeys: Set<ActionNode> } {
	const matches = actions ? matchNodes(key.actions, actions) : new Map<ActionNode, Match | undefined>();
	const fixedKeys = new Set<ActionNode>();
	for (const [node, match] of matches) {
		if (match && fixed.has(node) && match.monotony?.strict !== false) fixedKeys.add(match.node);
	}
	if (fixedKeys.size > 0) addComputed(key.actions, fixedKeys);
	return { matches, fixedKeys };
}

/** The beginning of `order` that rows have if they are read in the order of the sorting key. */
interface ReadOrder {
	readonly order: SortDescription;
	/** Number of columns of the key. */
	readonly prefix: number;
	readonly direction: 1 | -1;
}

/** Tables keep null and nan behind all other values. */
function hasNullsInPlace({ nullsDirection }: SortColumn, { type }: ActionNode, direction: 1 | -1): boolean {
	return nullsDirection === direction || !/float|nullable/.test(type.name);
}

/** How Proton makes a sort read in order. */
interface ReadInOrderWay {
	/** The steps below the sort were there already, so that `EXPLAIN` does not show the new order for them. */
	readonly isLate: boolean;
	/** The setting `query_plan_read_in_order`: a last column with the wrong direction counts for the order of the table too. */
	readonly usesPlan: boolean;
}

function orderFor(reading: Reading, wanted: SortDescription, usesPlan: boolean): ReadOrder | undefined {
	const { actions, key, fixed } = reading;
	const { matches, fixedKeys } = matchKey(reading);
	const order: SortColumn[] = [];
	let direction: 1 | -1 | 0 = 0;
	let position = 0;
	let prefix = 0;
	while (position < wanted.length && prefix < key.names.length) {
		const column = wanted[position]!;
		const keyNode = key.actions.find(key.names[prefix]!);
		if (column.collator || !keyNode) break;
		let current: 1 | -1 | 0 = 0;
		let strict = true;
		if (!actions) {
			if (keyNode.kind !== "input" || column.name !== key.names[prefix] || !hasNullsInPlace(column, keyNode, 1)) break;
			current = column.direction;
			position++;
			prefix++;
		} else {
			const node = actions.find(column.name);
			if (!node) break;
			const match = matches.get(node);
			if (match?.node === keyNode) {
				const { monotony } = match;
				if (!hasNullsInPlace(column, keyNode, monotony?.direction ?? 1)) break;
				current = monotony?.direction === -1 ? (-column.direction as 1 | -1) : column.direction;
				strict = monotony?.strict ?? true;
				position++;
				prefix++;
			} else if (fixedKeys.has(keyNode)) prefix++;
			else {
				if (!node.constant && !fixed.has(node)) break;
				order.push(column);
				position++;
			}
		}
		if (current !== 0 && direction !== 0 && current !== direction) {
			if (!usesPlan) prefix--;
			break;
		}
		if (direction === 0) direction = current;
		if (current !== 0) order.push(column);
		if (current !== 0 && !strict) break;
	}
	return direction === 0 || order.length === 0 ? undefined : { order, prefix, direction };
}

/** `EXPLAIN` goes on to show the order that the rows would have without a change of `source`, as Proton does. */
function keepOutputs(from: PlanStep, source: PlanStep): void {
	for (let step = from; step !== source; step = step.inputs[0]!) step.keepOutput();
}

/** Makes a table give its rows in the order of a sort. */
function readFor(step: PlanStep, { order, limit }: SortingStep, { isLate, usesPlan }: ReadInOrderWay): SortDescription | undefined {
	const reading = readingBelow(step);
	const found = reading && orderFor(reading, order, usesPlan);
	if (!found) return undefined;
	if (isLate) keepOutputs(step, reading.source);
	reading.source.readInOrder(found.prefix, found.direction, reading.keepsRows ? limit : 0);
	return found.order;
}

/** Lets a sort start from the order in which tables can be read. Gives back whether it does. */
export function readInOrder(step: PlanStep, way: ReadInOrderWay): boolean {
	if (!(step instanceof SortingStep) || step.kind !== "full") return false;
	const { input, order, limit, settings } = step;
	if (!(input instanceof UnionStep)) {
		const known = readFor(input, step, way);
		if (known) step.convertToFinish(known);
		return known !== undefined;
	}
	const orders = input.inputs.map((part) => readFor(part, step, way));
	const longest = orders.reduce<SortDescription>((best, known) => (known && known.length > best.length ? known : best), []);
	if (longest.length === 0) return false;
	input.inputs = input.inputs.map((part, i) => {
		const known = orders[i];
		if (!known) return new SortingStep(part, limit > 0 ? order : longest, limit, settings);
		return known.length < longest.length ? SortingStep.finish(part, known, longest, 0, settings) : part;
	});
	step.convertToFinish(longest);
	return true;
}

/** Lets the sort of a window function that reads a table directly start from its order. */
export function readInWindowOrder(step: PlanStep): void {
	if (!(step instanceof WindowStep) || !(step.input instanceof SortingStep)) return;
	const { input } = step.input;
	const source = input instanceof ExpressionStep ? input.input : input;
	if (!(source instanceof FilterableSource)) return;
	readInOrder(step.input, { isLate: true, usesPlan: false });
}

/** The best node for each node of the sorting key: the same one, or else one that follows it as strictly as can be. */
function followersOf(matches: ReadonlyMap<ActionNode, Match | undefined>): Map<ActionNode, { node: ActionNode; match: Match }> {
	const rank = ({ monotony }: Match): number => (!monotony ? 2 : monotony.strict ? 1 : 0);
	const best = new Map<ActionNode, { node: ActionNode; match: Match }>();
	for (const [node, match] of matches) {
		if (!match) continue;
		const known = best.get(match.node);
		if (!known || rank(match) > rank(known.match)) best.set(match.node, { node, match });
	}
	return best;
}

/** Lets `GROUP BY` make use of the order in which a table can be read. */
export function aggregateInOrder(step: PlanStep): void {
	if (!(step instanceof AggregatingStep) || step.inOrder || step.groupingSets.length > 0) return;
	const reading = readingBelow(step.input);
	if (!reading) return;
	const { actions, key, source } = reading;
	const { matches, fixedKeys } = matchKey(reading);
	const followers = followersOf(matches);
	const rest = new Set(step.params.keys);
	const order: SortColumn[] = [];
	const column = (name: string, direction: 1 | -1): SortColumn => ({ name, direction, nullsDirection: 1 });
	let direction: 1 | -1 | 0 = 0;
	let prefix = 0;
	while (rest.size > 0 && prefix < key.names.length) {
		const keyNode = key.actions.find(key.names[prefix]!);
		if (!keyNode) break;
		let current: 1 | -1 | 0 = 0;
		let strict = true;
		let name = key.names[prefix]!;
		if (!actions) {
			if (keyNode.kind !== "input" || !rest.has(name)) break;
			current = 1;
		} else {
			const follower = followers.get(keyNode);
			if (follower && rest.has(follower.node.name)) {
				name = follower.node.name;
				current = follower.match.monotony?.direction ?? 1;
				strict = follower.match.monotony?.strict ?? true;
			} else if (!fixedKeys.has(keyNode)) break;
		}
		prefix++;
		if (current !== 0 && direction !== 0 && current !== direction) break;
		if (current !== 0) {
			direction = current;
			order.push(column(name, current));
			rest.delete(name);
			if (!strict) break;
		}
	}
	if (order.length === 0) return;
	keepOutputs(step.input, source);
	source.readInOrder(prefix, 1, 0);
	step.applyOrder(order, [...order, ...[...rest].map((name) => column(name, 1))]);
}

/** Lets the first `DISTINCT` make use of the order in which a table can be read. `above` are the steps that follow. */
export function distinctInOrder(step: PlanStep, above: readonly PlanStep[]): void {
	if (!(step instanceof DistinctStep) || !step.preliminary) return;
	let source: PlanStep = step;
	while (source.inputs.length > 0) {
		if (!(source instanceof TransformStep) || !source.traits.sorting) return;
		source = source.input;
	}
	if (!(source instanceof FilterableSource) || !source.sortingKey) return;
	const columns = new Set(step.header.filter(({ constant }) => !constant).map(({ name }) => name));
	const { names } = source.sortingKey;
	let count = 0;
	while (count < names.length && columns.has(names[count]!)) count++;
	if (count !== columns.size) return;
	const { sorted } = source.output;
	if (sorted?.scope !== "chunk" && count <= (sorted?.columns.length ?? 0)) return;
	for (const next of above) next.keepOutput();
	source.readInOrder(count, 0, step.limitHint);
}
