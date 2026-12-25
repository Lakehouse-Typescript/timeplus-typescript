import { columnTypeName } from "../functions/core/structure.ts";
import type { ActionNode, ActionsDag } from "../interpreter/actions.ts";
import { JsonMap } from "./json-text.ts";
import { ColumnSet } from "./sets.ts";

/** The name of a constant column. The set of a subquery has not been made yet, so it is not constant. */
function constantName(node: ActionNode): string {
	if (node.type.id === "set") return node.constant instanceof ColumnSet && node.constant.future ? "set" : "const(set)";
	return `const(${columnTypeName(node.type)})`;
}

const nodeTypes = { input: "INPUT", constant: "COLUMN", alias: "ALIAS", array_join: "ARRAY_JOIN", function: "FUNCTION" } as const;

interface PlacedAction {
	readonly node: ActionNode;
	readonly args: { position: number; readonly neededLater: boolean }[];
	readonly result: number;
}

/** The order in which Proton computes the nodes, and the places where it puts their results. */
export function placeActions(dag: ActionsDag): { actions: PlacedAction[]; places: number; positions: number[] } {
	interface Info {
		readonly parents: ActionNode[];
		position: number;
		childrenDone: number;
		parentsDone: number;
	}
	const infos = new Map<ActionNode, Info>();
	for (const node of dag.nodes) infos.set(node, { parents: [], position: -1, childrenDone: 0, parentsDone: 0 });
	for (const node of dag.nodes) for (const child of node.children) infos.get(child)!.parents.push(node);
	const results = new Set(dag.outputs);

	const ready = dag.nodes.filter((node) => node.children.length === 0);
	const readyJoins: ActionNode[] = [];
	const free: number[] = [];
	const actions: PlacedAction[] = [];
	let places = 0;
	while (ready.length > 0 || readyJoins.length > 0) {
		const node = (ready.length > 0 ? ready : readyJoins).shift()!;
		const info = infos.get(node)!;
		info.position = free.pop() ?? places++;
		const args = node.children.map((child) => {
			const argument = infos.get(child)!;
			argument.parentsDone++;
			const neededLater = results.has(child) || argument.parentsDone !== argument.parents.length;
			if (!neededLater) free.push(argument.position);
			return { position: argument.position, neededLater };
		});
		if (node.kind === "input") args.push({ position: dag.inputs.indexOf(node), neededLater: info.parents.length > 0 });
		actions.push({ node, args, result: info.position });
		for (const parent of info.parents) {
			const above = infos.get(parent)!;
			if (++above.childrenDone === parent.children.length) (parent.kind === "array_join" ? readyJoins : ready).push(parent);
		}
	}
	return { actions, places, positions: dag.outputs.map((node) => infos.get(node)!.position) };
}

export function actionText({ node, args, result }: PlacedAction): string {
	const places = args.map(({ position, neededLater }) => `${neededLater ? ":" : "::"} ${position}`);
	let text: string;
	if (node.kind === "constant") text = `COLUMN ${constantName(node)}`;
	else if (node.kind === "input") text = `INPUT ${places[0]}`;
	else if (node.kind === "alias") text = `ALIAS ${node.children[0]!.name} ${places[0]}`;
	else if (node.kind === "array_join") text = `ARRAY JOIN ${node.children[0]!.name} ${places[0]}`;
	else text = `FUNCTION ${node.function!.name}(${node.children.map((child, k) => `${child.name} ${places[k]}`).join(", ")})`;
	return `${text} -> ${node.name} ${node.type.name} : ${result}`;
}

/** What `EXPLAIN actions = 1` says about one node. */
export function describeAction(dag: ActionsDag, node: ActionNode): string | undefined {
	const action = placeActions(dag).actions.find((placed) => placed.node === node);
	return action && actionText(action);
}

/** Lines of `EXPLAIN actions = 1` for expressions. */
export function describeActions(dag: ActionsDag, withPositions = true): string[] {
	const { actions, positions } = placeActions(dag);
	const lines = actions.map((action, i) => (i === 0 ? "Actions: " : "         ") + actionText(action));
	if (withPositions) lines.push(`Positions:${positions.map((position) => ` ${position}`).join("")}`);
	return lines;
}

export function describeActionsJson(dag: ActionsDag): JsonMap {
	const { actions, positions } = placeActions(dag);
	const columns = (nodes: readonly ActionNode[]): JsonMap[] =>
		nodes.map(({ name, type }) => new JsonMap().add("Name", name).add("Type", type.name));
	const list = actions.map(({ node, args, result }) => {
		const map = new JsonMap().add("Node Type", nodeTypes[node.kind]).add("Result Type", node.type.name);
		// Proton writes this key twice.
		if (node.name !== "") map.add("Result Type", nodeTypes[node.kind]);
		if (node.constant && node.kind !== "input") map.add("Column", constantName(node));
		if (node.function) map.add("Function", node.function.name).add("Compiled", false);
		return map
			.add(
				"Arguments",
				args.map(({ position }) => position),
			)
			.add(
				"Removed Arguments",
				args.filter(({ neededLater }) => !neededLater).map(({ position }) => position),
			)
			.add("Result", result);
	});
	return new JsonMap()
		.add("Inputs", columns(dag.inputs))
		.add("Actions", list)
		.add("Outputs", columns(dag.outputs))
		.add("Positions", positions)
		.add("Project Input", dag.projectsInput);
}
