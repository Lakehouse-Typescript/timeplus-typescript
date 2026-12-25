import { Block } from "../../common/block.ts";
import { ByteReader, ByteWriter } from "../../common/bytes.ts";
import { NativeReader, NativeWriter } from "../../formats/native.ts";
import { type FunctionContext, findFunction } from "../../functions/function.ts";
import { type ActionKind, type ActionNode, ActionsDag } from "../../interpreter/actions.ts";
import { type DataType, parseType } from "../../types/index.ts";

/** Expressions without the objects of the engine, so that they can go to another thread. */

/** Something that only the thread of the engine can do. */
export class OnlyHere extends Error {}

interface PlainNode {
	readonly kind: ActionKind;
	readonly name: string;
	readonly type: string;
	/** Numbers of nodes that come before this one. */
	readonly children: readonly number[];
	/** Position among the constants, or -1. */
	readonly constant: number;
	readonly function: string | undefined;
	readonly deterministic: boolean;
}

export interface PlainActions {
	readonly nodes: readonly PlainNode[];
	readonly inputs: readonly number[];
	readonly outputs: readonly number[];
	readonly projectsInput: boolean;
	readonly isProjected: boolean;
	/** One block of one row in the native format. */
	readonly constants: Uint8Array;
}

/** Types that are not what their names say, or whose values are more than bytes. */
const isSpecial = ({ id }: DataType): boolean => id === "function" || id === "set" || id === "aggregate_function";

export function plainActions(dag: ActionsDag): PlainActions {
	const numbers = new Map<ActionNode, number>();
	const nodes: PlainNode[] = [];
	const constants: { name: string; type: DataType; column: NonNullable<ActionNode["constant"]> }[] = [];
	const visit = (node: ActionNode): number => {
		const known = numbers.get(node);
		if (known !== undefined) return known;
		const { kind, name, type, constant, function: call, deterministic } = node;
		if (isSpecial(type)) throw new OnlyHere(`the type of ${name}`);
		if (call) {
			const { stateful, ofServer, deterministicInQuery } = call;
			const isPlain = !stateful && !ofServer && call.deterministic !== false && deterministicInQuery !== false;
			if (!constant && !isPlain) throw new OnlyHere(`function ${call.name}`);
			if (findFunction(call.name) !== call) throw new OnlyHere(`function ${call.name}, which is not the usual one`);
		}
		const children = node.children.map(visit);
		let place = -1;
		if (constant) place = constants.push({ name: "", type, column: constant }) - 1;
		nodes.push({ kind, name, type: type.name, children, constant: place, function: call?.name, deterministic });
		numbers.set(node, nodes.length - 1);
		return nodes.length - 1;
	};
	const inputs = dag.inputs.map(visit);
	const outputs = dag.outputs.map(visit);
	dag.nodes.forEach(visit);
	const bytes = new ByteWriter();
	new NativeWriter(bytes).write(new Block(constants, 1));
	return { nodes, inputs, outputs, projectsInput: dag.projectsInput, isProjected: dag.isProjected, constants: bytes.copy() };
}

/** The expressions again. */
export function actionsOf(plain: PlainActions, context: FunctionContext): ActionsDag {
	const constants = new NativeReader().read(new ByteReader(plain.constants))!.columns;
	const dag = new ActionsDag(context);
	for (const { kind, name, type, children, constant, function: call, deterministic } of plain.nodes) {
		const definition = call === undefined ? undefined : findFunction(call);
		if (call !== undefined && !definition) throw new OnlyHere(`function ${call}`);
		dag.nodes.push({
			kind,
			name,
			type: parseType(type),
			children: children.map((child) => dag.nodes[child]!),
			constant: constant < 0 ? undefined : constants[constant]!.column,
			function: definition,
			deterministic,
		});
	}
	dag.inputs = plain.inputs.map((node) => dag.nodes[node]!);
	dag.outputs = plain.outputs.map((node) => dag.nodes[node]!);
	dag.projectsInput = plain.projectsInput;
	dag.isProjected = plain.isProjected;
	return dag;
}
