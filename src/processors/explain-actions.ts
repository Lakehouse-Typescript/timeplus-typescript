import type { ActionNode, ActionsDag } from "../interpreter/actions.ts";
import { type DataType, isArray, isLowCardinality, isMap, isNullable, isTuple, isVariant } from "../types/index.ts";
import { JsonMap } from "./json-text.ts";
import { ColumnSet } from "./sets.ts";

/** Names of columns in memory where they are not those of the type. */
const storedAs: Partial<Record<DataType["id"], string>> = {
	bool: "uint8",
	date: "uint16",
	date32: "int32",
	datetime: "uint32",
	enum8: "int8",
	enum16: "int16",
	interval: "int64",
	decimal32: "decimal32",
	decimal64: "decimal64",
	decimal128: "decimal128",
	decimal256: "decimal256",
	datetime64: "datetime64",
};

function columnName(type: DataType): string {
	if (isLowCardinality(type)) return "ColumnLowCardinality";
	if (isNullable(type)) return `nullable(${columnName(type.nested)})`;
	if (isArray(type)) return `array(${columnName(type.nested)})`;
	if (isTuple(type)) return `tuple(${type.elements.map(columnName).join(", ")})`;
	if (isMap(type)) return `map(${columnName(type.key)}, ${columnName(type.value)})`;
	if (isVariant(type)) return `variant(${type.variants.map(columnName).join(", ")})`;
	return storedAs[type.id] ?? type.baseName;
}

/** The name of a constant column. The set of a subquery has not been made yet, so it is not constant. */
function constantName(node: ActionNode): string {
	if (node.type.id === "set") return node.constant instanceof ColumnSet && node.constant.future ? "set" : "const(set)";
	return `const(${columnName(node.type)})`;
}

const nodeTypes = { input: "INPUT", constant: "COLUMN", alias: "ALIAS", array_join: "ARRAY_JOIN", function: "FUNCTION" } as const;

interface PlacedAction {
	readonly node: ActionNode;
	readonly args: { position: number; readonly neededLater: boolean }[];
	readonly result: number;
}

/** The order in which Proton computes the nodes, and the places where it puts their results. */
function placeActions(dag: ActionsDag): { actions: PlacedAction[]; positions: number[] } {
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
	return { actions, positions: dag.outputs.map((node) => infos.get(node)!.position) };
}

/** Lines of `EXPLAIN actions = 1` for expressions. */
export function describeActions(dag: ActionsDag, withPositions = true): string[] {
	const { actions, positions } = placeActions(dag);
	const lines = actions.map(({ node, args, result }, i) => {
		const places = args.map(({ position, neededLater }) => `${neededLater ? ":" : "::"} ${position}`);
		let text: string;
		if (node.kind === "constant") text = `COLUMN ${constantName(node)}`;
		else if (node.kind === "input") text = `INPUT ${places[0]}`;
		else if (node.kind === "alias") text = `ALIAS ${node.children[0]!.name} ${places[0]}`;
		else if (node.kind === "array_join") text = `ARRAY JOIN ${node.children[0]!.name} ${places[0]}`;
		else text = `FUNCTION ${node.function!.name}(${node.children.map((child, k) => `${child.name} ${places[k]}`).join(", ")})`;
		return `${i === 0 ? "Actions: " : "         "}${text} -> ${node.name} ${node.type.name} : ${result}`;
	});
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
