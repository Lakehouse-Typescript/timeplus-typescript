import { type Column, type ColumnArray, ColumnConst, ColumnMap } from "../columns/index.ts";
import type { Header, NameAndType } from "../common/block.ts";
import { DbError } from "../common/errors.ts";
import { checkMemory, limitsMemory } from "../common/memory-limit.ts";
import { dumpStructure } from "../functions/core/structure.ts";
import {
	type Argument,
	ColumnFunction,
	executeFunction,
	type FunctionContext,
	type FunctionDefinition,
	type FunctionMemory,
	findFunction,
	isFoldable,
	plainColumn,
	resolveReturnType,
} from "../functions/function.ts";
import { NotReady } from "../functions/not-ready.ts";
import { backQuoteIfNeeded } from "../parser/index.ts";
import { describeAction } from "../processors/explain-actions.ts";
import { ColumnSet } from "../processors/sets.ts";
import { type DataType, isArray, isLowCardinality, isMap, isNullable, isTuple, removeLowCardinality } from "../types/index.ts";
import { checkNonConstantColumns, checkTemporaryColumns } from "./temporary-columns.ts";

export type ActionKind = "input" | "constant" | "alias" | "array_join" | "function";

/** One column of an {@link ActionsDag}: something read, or worked out from other columns. */
export interface ActionNode {
	readonly kind: ActionKind;
	name: string;
	readonly type: DataType;
	readonly children: readonly ActionNode[];
	/** One row, if the value is known ahead: for constants and for functions of constants. */
	readonly constant?: Column | undefined;
	readonly function?: FunctionDefinition | undefined;
	/** What errors of the function say behind their own text. */
	readonly purpose?: string | undefined;
	/** What a stateful function remembers. Copies of the node share it, so a call stays one also if it is computed at several places. */
	readonly memory?: FunctionMemory | undefined;
	/** False if the value can be another one in the next query, as for `now()`, also when it has become a constant. */
	readonly deterministic: boolean;
}

/** The value is there now, and not only once the sets of the query are filled. */
const isKnown = (node: ActionNode): boolean => node.constant !== undefined && !(node.constant instanceof ColumnSet && node.constant.future);

/** The type that `array_join` takes apart: an array, or a map as an array of tuples. */
export function arrayJoinElement(type: DataType): DataType | undefined {
	if (isArray(type)) return type.nested;
	if (isMap(type)) return type.nested.nested;
	return undefined;
}

function toArray(column: Column): ColumnArray {
	const full = column.full();
	return full instanceof ColumnMap ? full.nested : (full as ColumnArray);
}

function withPurpose<T>(purpose: string | undefined, compute: () => T): T {
	try {
		return compute();
	} catch (error) {
		if (purpose && error instanceof DbError) error.addMessage(purpose);
		throw error;
	}
}

/** Whether one of the arguments is a constant null, which makes most functions null. */
function isNullAnyway({ function: called, children, type }: ActionNode, values: readonly (Column | undefined)[]): boolean {
	if (called!.ownNulls || !isNullable(removeLowCardinality(type))) return false;
	return values.some((value, i) => {
		const own = children[i]!.type;
		return value !== undefined && isNullable(called!.ownLowCardinality ? own : removeLowCardinality(own)) && value.isNullAt(0);
	});
}

/** Functions that give back one of their arguments if it cannot be null. */
const passOn: ReadonlySet<string> = new Set(["coalesce", "if_null"]);

/** The result of a function if it is the same for all rows, given the values of the arguments that are known. */
function constantResult(node: ActionNode, values: readonly (Column | undefined)[], context: FunctionContext): Column | undefined {
	const definition = node.function!;
	if (values.includes(undefined)) {
		if (isNullAnyway(node, values)) return node.type.defaults(1);
		const { type } = node.children[0]!;
		const isTest = definition.name === "is_null" || definition.name === "is_not_null";
		if (isTest && !isNullable(type) && !isLowCardinality(type) && type.id !== "variant" && type.id !== "dynamic") {
			return node.type.columnOf([definition.name === "is_not_null"]);
		}
		if (passOn.has(definition.name)) return constantOfRun(node, values, 0, context);
		const infos = node.children.map((child, i) => ({ type: child.type, name: child.name, constant: values[i] }));
		return definition.constantResult?.(infos, node.type, context);
	}
	// For one row there would be no telling whether the result is a constant.
	return constantOfRun(node, values, 2, context);
}

function constantOfRun(node: ActionNode, values: readonly (Column | undefined)[], rows: number, context: FunctionContext) {
	const args = node.children.map(({ type, name }, i): Argument => {
		const value = values[i];
		return { type, name, column: value ? new ColumnConst(value, rows) : type.createColumn() };
	});
	const result = executeFunction(node.function!, args, node.type, rows, context);
	return result instanceof ColumnConst ? result.data : undefined;
}

/** The branch of `if` that a constant condition picks, if that is a constant too, or the constant that both branches are. */
function pickedConstant(node: ActionNode, values: readonly (Column | undefined)[], context: FunctionContext): Column | undefined {
	const [condition, then] = values;
	if (then && node.children[1] === node.children[2] && !isTuple(node.type)) return then;
	if (!condition || !values[condition.isNullAt(0) || Number(condition.get(0)) === 0 ? 2 : 1]) return undefined;
	const known = values.map((value, i) => value ?? node.children[i]!.type.defaults(1));
	return constantResult(node, known, context);
}

/**
 * The result of a function that is a constant only when it runs: because the arguments have become constants with the input or in its
 * place, as the condition of a filter does, because an argument is `NULL`, or because `if` has no choice.
 */
function followingConstant(node: ActionNode, constantOf: (node: ActionNode) => Column | undefined, context: FunctionContext) {
	const { deterministicInQuery, ownNulls, name } = node.function!;
	if (deterministicInQuery === false) return undefined;
	if (!ownNulls && node.children.some(({ type }) => isNullable(type) && type.onlyNull)) return node.type.defaults(1);
	const values = node.children.map((child) => (child.constant && !isKnown(child) ? undefined : constantOf(child)));
	try {
		if (name === "if") return pickedConstant(node, values, context);
		const isKnownNow = node.children.some((child, i) => values[i] && !child.constant);
		const isReplaced = values.includes(undefined)
			? passOn.has(name) || isNullAnyway(node, values)
			: isFoldable(node.function!, node.children);
		return isKnownNow || isReplaced ? constantResult(node, values, context) : undefined;
	} catch {
		// Wrong values come up when the function runs.
		return undefined;
	}
}

/** Expressions as a graph: each node is a column with a name and a type. */
export class ActionsDag {
	readonly context: FunctionContext;
	nodes: ActionNode[] = [];
	inputs: ActionNode[] = [];
	/** What comes out, in order. */
	outputs: ActionNode[] = [];
	/** Columns of the input that are not among {@link inputs} are left out of the result. */
	projectsInput = false;
	/** The outputs are those that {@link project} was called for. */
	isProjected = false;

	constructor(context: FunctionContext, inputs: Header = []) {
		this.context = context;
		for (const { name, type, constant } of inputs) {
			const input = this.addInput(name, type, constant);
			this.outputs.push(constant ? this.addConstant(name, type, constant) : input);
		}
	}

	#add(node: ActionNode): ActionNode {
		this.nodes.push(node);
		if (node.kind === "input") this.inputs.push(node);
		return node;
	}

	addInput(name: string, type: DataType, constant?: Column): ActionNode {
		return this.#add({ kind: "input", name, type, children: [], constant, deterministic: true });
	}

	addConstant(name: string, type: DataType, constant: Column, deterministic = true): ActionNode {
		const column = constant instanceof ColumnConst ? constant.data : constant;
		return this.#add({ kind: "constant", name, type, children: [], constant: column, deterministic });
	}

	addAlias(child: ActionNode, name: string): ActionNode {
		const { type, constant } = child;
		return this.#add({ kind: "alias", name, type, children: [child], constant, deterministic: child.deterministic });
	}

	addArrayJoin(child: ActionNode, name = `array_join(${child.name})`): ActionNode {
		const type = arrayJoinElement(child.type);
		if (!type) throw new DbError("TYPE_MISMATCH", "ARRAY JOIN requires array argument");
		return this.#add({ kind: "array_join", name, type, children: [child], deterministic: true });
	}

	/** Adds a call. If all arguments are known, so is the result. */
	addFunction(definition: FunctionDefinition, children: readonly ActionNode[], name?: string, purpose?: string): ActionNode {
		const infos = children.map((child) => ({ type: child.type, name: child.name, constant: isKnown(child) ? child.constant : undefined }));
		const type = resolveReturnType(definition, infos, this.context);
		let constant: Column | undefined;
		const isElsewhere = definition.ofServer && this.context.isDistributed;
		if (!definition.stateful && !isElsewhere) {
			const isFixed = definition.deterministicInQuery !== false;
			if (isFoldable(definition, children) && children.every(isKnown)) {
				const args = children.map(
					(child): Argument => ({ type: child.type, name: child.name, column: new ColumnConst(child.constant!, 1) }),
				);
				// Random values are thrown away, but wrong arguments come up before the query runs.
				const result = withPurpose(purpose, () => executeFunction(definition, args, type, 1, this.context).full());
				checkMemory(result.byteSize(), this.context.settings);
				if (isFixed) constant = result;
			} else if (isFixed) constant = definition.constantResult?.(infos, type, this.context);
		}
		return this.#add({
			kind: "function",
			name: name ?? `${definition.name}(${children.map((child) => child.name).join(", ")})`,
			type,
			children: [...children],
			constant,
			function: definition,
			purpose,
			memory: definition.stateful ? new Map() : undefined,
			deterministic: definition.deterministic !== false && (!constant || children.every((child) => child.deterministic)),
		});
	}

	find(name: string): ActionNode | undefined {
		return this.outputs.find((node) => node.name === name);
	}

	/** Like {@link find}, but throws if there is no such output. */
	get(name: string): ActionNode {
		const node = this.find(name);
		if (!node) throw new DbError("UNKNOWN_IDENTIFIER", `Unknown identifier: '${name}'`);
		return node;
	}

	/** Puts a node in the place of the output with the same name, or behind the last one. */
	setOutput(node: ActionNode): void {
		const index = this.outputs.findIndex((output) => output.name === node.name);
		if (index < 0) this.outputs.push(node);
		else this.outputs[index] = node;
	}

	/** The inputs as a header. */
	get required(): Header {
		return this.inputs;
	}

	get requiredNames(): string[] {
		return this.inputs.map((node) => node.name);
	}

	get names(): string[] {
		return this.outputs.map((node) => node.name);
	}

	/** Gives outputs other names and leaves out all others. */
	project(names: Iterable<readonly [name: string, alias: string]>): void {
		const byName = new Map<string, ActionNode>();
		for (const node of this.outputs) if (!byName.has(node.name)) byName.set(node.name, node);
		const outputs: ActionNode[] = [];
		for (const [name, alias] of names) {
			const node = byName.get(name);
			if (!node) throw new DbError("UNKNOWN_IDENTIFIER", `Unknown column: ${name}, there are only columns ${this.names.join(", ")}`);
			outputs.push(alias !== "" && alias !== name ? this.addAlias(node, alias) : node);
		}
		this.outputs = outputs;
		this.projectsInput = true;
		this.isProjected = true;
		this.removeUnused();
	}

	/** Keeps only outputs with these names, in the order that they have now. */
	keepOutputs(names: ReadonlySet<string> | readonly string[]): void {
		if (Array.isArray(names)) this.outputs = names.map((name) => this.get(name));
		else {
			const wanted = new Set(names as ReadonlySet<string>);
			this.outputs = this.outputs.filter((node) => wanted.delete(node.name));
			for (const name of wanted)
				throw new DbError("UNKNOWN_IDENTIFIER", `Unknown column: ${name}, there are only columns ${this.names.join(", ")}`);
		}
	}

	/** Drops nodes that no output needs. `array_join` stays, since it changes the number of rows. */
	removeUnused(keepInputs = false, foldConstants = true): void {
		const used = new Map<ActionNode, ActionNode>();
		const visit = (node: ActionNode): ActionNode => {
			const known = used.get(node);
			if (known) return known;
			let kept = node;
			if (foldConstants && node.children.length > 0 && node.constant) {
				const deterministic = node.deterministic && node.children.every((child) => child.deterministic);
				kept = { kind: "constant", name: node.name, type: node.type, children: [], constant: node.constant, deterministic };
			} else {
				const children = node.children.map(visit);
				if (children.some((child, i) => child !== node.children[i])) kept = { ...node, children };
			}
			used.set(node, kept);
			return kept;
		};
		this.outputs = this.outputs.map(visit);
		for (const node of this.nodes) if (node.kind === "array_join") visit(node);
		if (keepInputs) for (const node of this.inputs) visit(node);
		this.nodes = this.nodes.filter((node) => used.has(node)).map((node) => used.get(node)!);
		this.inputs = this.inputs.filter((node) => used.has(node)).map((node) => used.get(node)!);
	}

	clone(): ActionsDag {
		const copy = new ActionsDag(this.context);
		const map = new Map<ActionNode, ActionNode>();
		const visit = (node: ActionNode): ActionNode => {
			let same = map.get(node);
			if (!same) {
				same = { ...node, children: node.children.map(visit) };
				map.set(node, same);
			}
			return same;
		};
		copy.nodes = this.nodes.map(visit);
		copy.inputs = this.inputs.map(visit);
		copy.outputs = this.outputs.map(visit);
		copy.projectsInput = this.projectsInput;
		copy.isProjected = this.isProjected;
		return copy;
	}

	/** Just what the given nodes need, with them as outputs. */
	subgraph(outputs: readonly ActionNode[], removeAliases = false): ActionsDag {
		const result = new ActionsDag(this.context);
		const map = new Map<ActionNode, ActionNode>();
		const visit = (node: ActionNode): ActionNode => {
			const known = map.get(node);
			if (known) return known;
			const children = node.children.map(visit);
			const copy = removeAliases && node.kind === "alias" ? children[0]! : result.#add({ ...node, children });
			map.set(node, copy);
			return copy;
		};
		result.outputs = outputs.map(visit);
		return result;
	}

	/** Expressions that do `first` and then `second`. Outputs of `first` that `second` does not take stay, unless `second` projects its input. */
	static merge(first: ActionsDag, second: ActionsDag): ActionsDag {
		const result = first.clone();
		result.append(second);
		return result;
	}

	/** Goes on with what `second` does, as {@link merge}, but in place: the nodes that are there stay the same objects. */
	append(second: ActionsDag): void {
		const available = new Map<string, ActionNode[]>();
		for (const node of this.outputs) {
			const list = available.get(node.name);
			if (list) list.push(node);
			else available.set(node.name, [node]);
		}
		const map = new Map<ActionNode, ActionNode>();
		/** How often each output is taken: one node can come out several times. */
		const taken = new Map<ActionNode, number>();
		for (const input of second.inputs) {
			const found = available.get(input.name)?.shift();
			if (found) {
				taken.set(found, (taken.get(found) ?? 0) + 1);
				map.set(input, found);
			} else {
				if (this.projectsInput) {
					throw new DbError("NOT_FOUND_COLUMN_IN_BLOCK", `Cannot find column ${input.name} in ActionsDAG result ${this.names.join(", ")}`);
				}
				map.set(input, this.#add({ ...input }));
			}
		}
		const visit = (node: ActionNode): ActionNode => {
			let copy = map.get(node);
			if (!copy) {
				copy = this.#add({ ...node, children: node.children.map(visit) });
				map.set(node, copy);
			}
			return copy;
		};
		for (const node of second.nodes) visit(node);
		const outputs = second.outputs.map(visit);
		if (!second.projectsInput) {
			for (const node of this.outputs) {
				const count = taken.get(node) ?? 0;
				if (count > 0) taken.set(node, count - 1);
				else outputs.push(node);
			}
		}
		this.outputs = outputs;
		this.projectsInput ||= second.projectsInput;
		this.isProjected ||= second.isProjected;
	}

	/**
	 * Splits in two: the first part computes `nodes` and all they need, the second the rest.
	 * Doing both one after the other is the same as doing the whole.
	 */
	split(nodes: ReadonlySet<ActionNode>): [first: ActionsDag, second: ActionsDag] {
		const inFirst = new Set<ActionNode>();
		const mark = (node: ActionNode): void => {
			if (inFirst.has(node)) return;
			inFirst.add(node);
			node.children.forEach(mark);
		};
		nodes.forEach(mark);

		const first = new ActionsDag(this.context);
		const second = new ActionsDag(this.context);
		const toFirst = new Map<ActionNode, ActionNode>();
		const toSecond = new Map<ActionNode, ActionNode>();
		const outputs = new Set(this.outputs);
		/** Nodes that the second part takes from the first one. */
		const passed: ActionNode[] = [];
		const pass = (node: ActionNode): ActionNode => {
			passed.push(node);
			return second.addInput(node.name, node.type);
		};
		const visited = new Set<ActionNode>();
		const visit = (node: ActionNode): void => {
			if (visited.has(node)) return;
			visited.add(node);
			node.children.forEach(visit);
			if (inFirst.has(node)) {
				toFirst.set(node, first.#add({ ...node, children: node.children.map((child) => toFirst.get(child)!) }));
				if (outputs.has(node)) toSecond.set(node, pass(node));
				return;
			}
			const children = node.children.map((child) => {
				let copy = toSecond.get(child);
				if (!copy) {
					copy = child.kind === "constant" ? second.#add({ ...child }) : pass(child);
					toSecond.set(child, copy);
				}
				return copy;
			});
			toSecond.set(node, second.#add({ ...node, children }));
			if (node.kind === "input") {
				toFirst.set(node, first.#add({ ...node }));
				passed.push(node);
			}
		};
		this.nodes.forEach(visit);
		first.inputs = this.inputs.map((node) => toFirst.get(node)!);
		first.outputs = passed.map((node) => toFirst.get(node)!);
		second.inputs = passed.map((node) => toSecond.get(node)!);
		second.outputs = this.outputs.map((node) => toSecond.get(node)!);
		second.projectsInput = this.projectsInput;
		return [first, second];
	}

	get hasArrayJoin(): boolean {
		return this.nodes.some((node) => node.kind === "array_join");
	}

	get hasStateful(): boolean {
		return this.nodes.some((node) => node.function?.stateful);
	}

	/** Nothing is computed: columns are only left out, renamed or put in another order. */
	get isTrivial(): boolean {
		return this.nodes.every((node) => node.kind !== "function" && node.kind !== "array_join");
	}

	/** Names, types and constants of what comes out for a given input. */
	resultHeader(input: Header): Header {
		return new CompiledActions(this, input, false).header;
	}

	/** The value of an output if it is the same for all rows, also where that follows only from the constants of the input. */
	constantOf(output: string | ActionNode, input: Header): Column | undefined {
		const given = new Map(input.map((column) => [column.name, column.constant]));
		const values = new Map<ActionNode, Column | undefined>();
		const visit = (node: ActionNode): Column | undefined => {
			if (node.constant) return isKnown(node) ? node.constant : undefined;
			if (values.has(node)) return values.get(node);
			let value = node.kind === "input" ? given.get(node.name) : undefined;
			if (node.kind === "alias") value = visit(node.children[0]!);
			if (node.kind === "function" && node.children.length > 0) value = constantResult(node, node.children.map(visit), this.context);
			values.set(node, value);
			return value;
		};
		return visit(typeof output === "string" ? this.get(output) : output);
	}

	/** Throws if outputs with the same name are not of the same type. */
	checkNames(input: () => Header): void {
		const first = new Map<string, ActionNode>();
		const show = (node: ActionNode): string => {
			const constant = this.constantOf(node, input());
			const column = constant ? new ColumnConst(constant, 0) : node.type.createColumn();
			return `${node.name} ${node.type.name} ${dumpStructure(column, node.type)}`;
		};
		for (const node of this.outputs) {
			const other = first.get(node.name);
			if (!other) first.set(node.name, node);
			else if (!other.type.equals(node.type)) {
				const message = "Block structure mismatch in (columns with identical name must have identical structure) stream: different types:";
				throw new DbError("AMBIGUOUS_COLUMN_NAME", `${message}\n${show(other)}\n${show(node)}`);
			}
		}
	}

	/**
	 * Changes columns to the types and names of `target`, by position or by name. Columns that are not constant in `target` will not be.
	 * With `casted` changed columns are added at the end under names of their own, which `casted` gets, and the old ones stay.
	 */
	static converting(
		context: FunctionContext,
		source: Header,
		target: Header,
		mode: "position" | "name",
		cast: FunctionDefinition,
		stringType: DataType,
		options: { ignoreConstants?: boolean; casted?: Map<string, string> } = {},
	): ActionsDag {
		if (mode === "position" && source.length !== target.length) {
			throw new DbError(
				"NUMBER_OF_COLUMNS_DOESNT_MATCH",
				`Number of columns doesn't match (source: ${source.length} and result: ${target.length})`,
			);
		}
		const { ignoreConstants, casted } = options;
		const dag = new ActionsDag(context, source);
		const byName = new Map<string, ActionNode[]>();
		if (mode === "name") for (const node of dag.inputs) byName.set(node.name, [...(byName.get(node.name) ?? []), node]);
		const outputs: ActionNode[] = [];
		const added: ActionNode[] = [];
		target.forEach((wanted, i) => {
			let node: ActionNode | undefined = mode === "position" ? dag.inputs[i] : byName.get(wanted.name)?.shift();
			if (!node) {
				if (!wanted.constant || !ignoreConstants) {
					const names = source.map(({ name }) => name).join(", ");
					throw new DbError(
						"THERE_IS_NO_COLUMN",
						`Cannot find column \`${wanted.name}\` in source stream, there are only columns: [${names}]`,
					);
				}
				node = dag.addConstant(wanted.name, wanted.type, wanted.constant);
			}
			const original = node;
			if (wanted.constant) {
				if (!node.constant) {
					throw new DbError(
						"ILLEGAL_COLUMN",
						`Cannot convert column \`${wanted.name}\` because it is non constant in source stream but must be constant in result`,
					);
				}
				if (ignoreConstants) node = dag.addConstant(wanted.name, wanted.type, wanted.constant);
				else if (node.type.equals(wanted.type) && node.constant.compare(0, wanted.constant, 0, 1) !== 0) {
					throw new DbError(
						"ILLEGAL_COLUMN",
						`Cannot convert column \`${wanted.name}\` because it is constant but values of constants are different in source and result`,
					);
				}
			}
			if (!node.type.equals(wanted.type)) {
				const { name } = wanted.type;
				const purpose = `while converting source column ${backQuoteIfNeeded(node.name)} to destination column ${backQuoteIfNeeded(wanted.name)}`;
				node = dag.addFunction(cast, [node, dag.addConstant(name, stringType, stringType.columnOf([name]))], undefined, purpose);
			} else if (node.type.name !== wanted.type.name) node = { ...dag.addAlias(node, node.name), type: wanted.type };
			if (isKnown(node) && !wanted.constant) node = dag.addFunction(findFunction("materialize")!, [node]);
			if (node.name === wanted.name) outputs.push(node);
			else if (casted) {
				if (byName.has(node.name)) {
					throw new DbError(
						"ILLEGAL_COLUMN",
						`Cannot convert column \`${wanted.name}\` to \`${node.name}\` because other column have same name`,
					);
				}
				casted.set(wanted.name, node.name);
				outputs.push(original);
				added.push(node);
			} else outputs.push(dag.addAlias(node, wanted.name));
		});
		dag.outputs = [...outputs, ...added];
		dag.projectsInput = true;
		dag.removeUnused();
		return dag;
	}
}

interface Step {
	readonly node: ActionNode;
	readonly args: readonly number[];
	/** Where the result goes. */
	readonly target: number;
	/** Computed only for rows where a function like `if` asks for it. */
	readonly lazy: boolean;
	/** Places that nothing needs after this step. */
	readonly release: readonly number[];
	/** Position of the column in the input. */
	readonly inputPosition: number;
	/** The type of an input that is read without its dictionary. */
	readonly dictionaryType: DataType | undefined;
	readonly context: FunctionContext;
}

/** A run that has not come to its end because a function has to wait. It goes on when it is started again with the same columns. */
interface PausedRun {
	readonly columns: readonly Column[];
	readonly step: number;
	readonly places: (Column | undefined)[];
	readonly rest: Column[];
	readonly inputs: readonly Column[];
	readonly count: number;
	readonly signals: readonly NotReady[];
}

/** An {@link ActionsDag} made ready to run on chunks with a given header. */
export class CompiledActions {
	/** What comes out: the outputs, and behind them the columns of the input that were not taken, unless the input is projected. */
	readonly header: Header;
	readonly #dag: ActionsDag;
	readonly #steps: readonly Step[];
	readonly #places: number;
	readonly #limitsMemory: boolean;
	readonly #outputs: readonly number[];
	readonly #rest: readonly number[];
	readonly #expands: boolean;
	/** Calls of stateful functions. */
	readonly #stateful: readonly StatefulContext[];
	#paused: PausedRun | undefined;

	/** What only the plan asks for is not limited by the settings for the number of columns. */
	constructor(dag: ActionsDag, input: Header, isLimited = true) {
		this.#dag = dag;
		const byName = new Map<string, number[]>();
		input.forEach(({ name }, position) => {
			const list = byName.get(name);
			if (list) list.push(position);
			else byName.set(name, [position]);
		});
		const positions = new Map<ActionNode, number>();
		const taken = new Set<number>();
		for (const node of dag.inputs) {
			const position = byName.get(node.name)?.shift();
			if (position === undefined) continue;
			positions.set(node, position);
			taken.add(position);
		}

		const wanted = new Set<ActionNode>();
		const order: ActionNode[] = [];
		const joins: ActionNode[] = [];
		const visit = (node: ActionNode): void => {
			if (wanted.has(node)) return;
			wanted.add(node);
			node.children.forEach(visit);
			(node.kind === "array_join" ? joins : order).push(node);
		};
		// Nodes that do not depend on array_join run before it, on fewer rows.
		const afterJoin = new Map<ActionNode, boolean>();
		const isAfterJoin = (node: ActionNode): boolean => {
			let after = afterJoin.get(node);
			if (after === undefined) {
				after = node.kind === "array_join" || node.children.some(isAfterJoin);
				afterJoin.set(node, after);
			}
			return after;
		};
		dag.outputs.forEach(visit);
		for (const node of dag.nodes) if (node.kind === "array_join") visit(node);
		this.#expands = joins.length > 0;
		const ordered = this.#expands ? orderWithJoins([...wanted], isAfterJoin) : order;

		const lazy = findLazyNodes(ordered, new Set(dag.outputs), dag.context);
		const place = new Map<ActionNode, number>();
		ordered.forEach((node, i) => {
			place.set(node, i);
		});
		const outputNodes = new Set(dag.outputs);
		const lastUse = new Map<ActionNode, number>();
		ordered.forEach((node, i) => {
			for (const child of node.children) lastUse.set(child, i);
		});
		const releases: number[][] = ordered.map(() => []);
		for (const [node, step] of lastUse) if (!outputNodes.has(node)) releases[step]!.push(place.get(node)!);
		// The type of `x in (…)` is known without the set, and has no dictionary then even if the column will have one.
		const comesWithDictionary = (node: ActionNode): boolean =>
			positions.has(node) && isLowCardinality(input[positions.get(node)!]!.type) && !isLowCardinality(node.type);
		this.#steps = ordered.map((node, i): Step => {
			const inputPosition = positions.get(node) ?? -1;
			if (node.kind === "input" && inputPosition < 0) {
				throw new DbError(
					"NOT_FOUND_COLUMN_IN_BLOCK",
					`Not found column ${node.name} in block. There are only columns: ${input.map(({ name }) => name).join(", ")}`,
				);
			}
			return {
				node,
				args: node.children.map((child) => place.get(child)!),
				target: i,
				lazy: lazy.has(node),
				release: releases[i]!,
				inputPosition,
				dictionaryType: comesWithDictionary(node) ? input[inputPosition]!.type : undefined,
				context: node.kind === "function" ? callContext(dag.context, node.memory) : dag.context,
			};
		});
		this.#stateful = this.#steps.flatMap(({ node, context }) => (node.memory ? [context as StatefulContext] : []));
		this.#places = ordered.length;
		this.#limitsMemory = limitsMemory(dag.context.settings);
		this.#outputs = dag.outputs.map((node) => place.get(node)!);
		this.#rest = dag.projectsInput ? [] : input.map((_, i) => i).filter((i) => !taken.has(i));
		const constants = new Map<ActionNode, Column | undefined>();
		const constantOf = (node: ActionNode): Column | undefined => {
			if (node.constant || node.kind === "constant") return node.constant;
			if (constants.has(node)) return constants.get(node);
			let constant: Column | undefined;
			if (node.kind === "input") constant = comesWithDictionary(node) ? undefined : input[positions.get(node)!]!.constant;
			else if (node.kind === "alias") constant = constantOf(node.children[0]!);
			else if (node.kind === "function" && !node.memory) constant = followingConstant(node, constantOf, dag.context);
			constants.set(node, constant);
			return constant;
		};
		if (isLimited) {
			checkTemporaryColumns(dag);
			checkNonConstantColumns(dag, (node) => constantOf(node) !== undefined);
		}
		this.header = [
			...dag.outputs.map((node): NameAndType => {
				const constant = constantOf(node);
				// A column may come as bool where uint8 was expected; then it leaves as bool too.
				const type = node.kind === "input" && !comesWithDictionary(node) ? input[positions.get(node)!]!.type : node.type;
				return constant ? { name: node.name, type, constant } : { name: node.name, type };
			}),
			...this.#rest.map((i) => input[i]!),
		];
	}

	/** What each of the stateful functions remembers. To compute rows that have nothing to do with the ones before, give them others. */
	get memories(): readonly FunctionMemory[] {
		return this.#stateful.map(({ memory }) => memory);
	}

	set memories(memories: readonly FunctionMemory[]) {
		for (const [i, context] of this.#stateful.entries()) context.memory = memories[i]!;
	}

	/** Computes no rows at all: what is wrong with the types of arguments comes up even if no rows follow. */
	check(input: Header): void {
		if (this.#stateful.length > 0) return;
		// Steps stand behind those that they need.
		const given = new Set<ActionNode>();
		for (const { node, inputPosition } of this.#steps) {
			if (node.constant) continue;
			if (node.kind === "input" ? input[inputPosition]?.constant : node.children.some((child) => given.has(child))) given.add(node);
		}
		const calls = this.#steps.flatMap(({ node }) =>
			node.kind === "function" && !node.constant ? [{ node, form: given.has(node) ? undefined : formOf(node) }] : [],
		);
		const isTried = ({ node, form }: (typeof calls)[number]) => form !== undefined && triedCalls.get(node.function!)?.has(form);
		if (calls.every(isTried)) return;
		if (this.runEmpty(input)) for (const { node, form } of calls) if (form !== undefined) rememberCall(node.function!, form);
	}

	/** The outputs without rows. Undefined if a subquery has to run first. */
	runEmpty(input: Header): readonly Column[] | undefined {
		const columns = input.map(({ type, constant }) => (constant ? new ColumnConst(constant, 0) : type.createColumn()));
		try {
			return this.run(columns, 0).columns;
		} catch (error) {
			if (!(error instanceof NotReady)) throw error;
			return undefined;
		} finally {
			this.#paused = undefined;
		}
	}

	/** Computes the outputs. Only `array_join` changes the number of rows. */
	run(columns: readonly Column[], rows: number): { columns: Column[]; rows: number } {
		const paused = this.#paused?.columns === columns ? this.#paused : undefined;
		this.#paused = undefined;
		const places = paused?.places ?? new Array<Column | undefined>(this.#places);
		let rest = paused?.rest ?? this.#rest.map((i) => columns[i]!);
		let inputs = paused?.inputs ?? columns;
		let count = paused?.count ?? rows;
		for (let step = paused?.step ?? 0; step < this.#steps.length; step++) {
			const { node, args, target, lazy, release, inputPosition, dictionaryType, context } = this.#steps[step]!;
			switch (node.kind) {
				case "input":
					places[target] = dictionaryType ? plainColumn(inputs[inputPosition]!, dictionaryType) : inputs[inputPosition]!;
					break;
				case "constant":
					places[target] = new ColumnConst(node.constant!, count);
					break;
				case "alias":
					places[target] = places[args[0]!];
					break;
				case "function": {
					if (node.constant) {
						places[target] = new ColumnConst(node.constant, count);
						break;
					}
					const values = args.map((place, i): Argument => {
						const child = node.children[i]!;
						return { column: places[place]!, type: child.type, name: child.name };
					});
					if (lazy) {
						places[target] = new ColumnFunction(count, values, 0, node.type, (inner, size) => executeLazy(node, inner, size, context));
						break;
					}
					const signals = paused?.step === step ? paused.signals : [];
					try {
						const result = executeFunction(node.function!, values, node.type, count, context);
						if (this.#limitsMemory) checkMemory(result.byteSize(), context.settings);
						places[target] = result;
					} catch (error) {
						if (error instanceof NotReady) {
							this.#paused = { columns, step, places, rest, inputs, count, signals: [...signals, error] };
						} else if (error instanceof DbError) {
							if (node.purpose) error.addMessage(node.purpose);
							if (count > 0) error.addMessage(`while executing '${describeAction(this.#dag, node)}'`);
						}
						throw error;
					}
					for (const signal of signals) signal.release();
					break;
				}
				case "array_join": {
					const array = toArray(places[args[0]!]!);
					const { offsets } = array;
					const total = offsets[offsets.length - 1]! - offsets[0]!;
					for (const place of release) places[place] = undefined;
					for (let i = 0; i < places.length; i++) {
						const column = places[i];
						if (column) places[i] = column instanceof ColumnConst ? new ColumnConst(column.data, total) : column.replicate(offsets);
					}
					rest = rest.map((column) => column.replicate(offsets));
					inputs = inputs.map((column) => column.replicate(offsets));
					places[target] = array.data.slice(offsets[0]!, offsets[offsets.length - 1]!);
					count = total;
					break;
				}
			}
			for (const place of release) places[place] = undefined;
		}
		const result = this.#outputs.map((place) => places[place]!);
		result.push(...rest);
		return { columns: result, rows: count };
	}
}

/** Calls that went well without rows, so that the same queries need not try them again and again. */
const triedCalls = new WeakMap<FunctionDefinition, Set<string>>();
/** Forms of one function that are kept. */
const MOST_FORMS = 200;

function rememberCall(definition: FunctionDefinition, form: string): void {
	let forms = triedCalls.get(definition);
	if (!forms || forms.size >= MOST_FORMS) {
		forms = new Set();
		triedCalls.set(definition, forms);
	}
	forms.add(form);
}

/**
 * The types and constants of the arguments of a call. Undefined with lambdas, whose code is not in them, and with large constants. Not to
 * be asked for if an argument is only constant in the input: the call may fail for its value alone.
 */
function formOf({ children }: ActionNode): string | undefined {
	let form = "";
	for (const { type, constant } of children) {
		if (type.id === "function") return undefined;
		form += `${type.name};`;
		if (!constant) continue;
		if (constant instanceof ColumnSet) return undefined;
		const value = constant.get(0);
		if ((typeof value === "object" && value !== null) || (typeof value === "string" && value.length > 100)) return undefined;
		form += `${typeof value}:${value};`;
	}
	return form;
}

/** Runs a call that was put off; its arguments may have been put off as well. */
function executeLazy(node: ActionNode, args: readonly Argument[], rows: number, context: FunctionContext): Column {
	const values = node.function!.shortCircuit
		? args
		: args.map((arg) =>
				arg.column instanceof ColumnFunction && arg.column.parameterCount === 0 ? { ...arg, column: arg.column.call([]).column } : arg,
			);
	return executeFunction(node.function!, values, node.type, rows, context);
}

type StatefulContext = FunctionContext & { memory: FunctionMemory };

/** Gives a call a place of its own to keep things in between chunks. */
function callContext(context: FunctionContext, memory: FunctionMemory | undefined): FunctionContext {
	return Object.create(context, {
		call: { value: new Map<string, unknown>(), enumerable: true },
		memory: { value: memory, enumerable: true, writable: true },
	}) as FunctionContext;
}

function orderWithJoins(nodes: readonly ActionNode[], isAfterJoin: (node: ActionNode) => boolean): ActionNode[] {
	const before = nodes.filter((node) => !isAfterJoin(node));
	const done = new Set<ActionNode>();
	const ordered: ActionNode[] = [];
	const visit = (node: ActionNode): void => {
		if (done.has(node)) return;
		done.add(node);
		node.children.forEach(visit);
		ordered.push(node);
	};
	before.forEach(visit);
	nodes.forEach(visit);
	return ordered;
}

/** Nodes that are only needed by some rows of functions such as `if`. */
function findLazyNodes(nodes: readonly ActionNode[], outputs: ReadonlySet<ActionNode>, context: FunctionContext): Set<ActionNode> {
	const lazy = new Set<ActionNode>();
	const mode = context.settings.string("short_circuit_function_evaluation");
	const shortCircuits = nodes.filter((node) => node.function?.shortCircuit && !node.constant);
	if (mode === "disable" || shortCircuits.length === 0) return lazy;

	const parents = new Map<ActionNode, ActionNode[]>();
	for (const node of nodes) {
		if (node.constant) continue;
		for (const child of new Set(node.children)) {
			const list = parents.get(child);
			if (list) list.push(node);
			else parents.set(child, [node]);
		}
	}

	interface Info {
		canBeLazy: boolean;
		/** For each function like `if` above the node: the arguments that it is part of. */
		ancestors: Map<ActionNode, Set<number>>;
	}
	const infos = new Map<ActionNode, Info>();
	const inspect = (node: ActionNode): Info => {
		const known = infos.get(node);
		if (known) return known;
		const info: Info = { canBeLazy: true, ancestors: new Map() };
		infos.set(node, info);
		const above = parents.get(node);
		if (outputs.has(node) || !above || (node.kind !== "function" && node.kind !== "alias") || node.constant) {
			info.canBeLazy = false;
			return info;
		}
		for (const parent of above) {
			const parentInfo = inspect(parent);
			const shortCircuit = parent.function?.shortCircuit;
			if (shortCircuit) {
				const indexes = info.ancestors.get(parent) ?? new Set<number>();
				parent.children.forEach((child, i) => {
					if (child !== node) return;
					if (shortCircuit.alwaysComputed(i, parent.children.length)) {
						if (!parentInfo.canBeLazy) info.canBeLazy = false;
					} else indexes.add(i);
				});
				info.ancestors.set(parent, indexes);
			} else info.canBeLazy &&= parentInfo.canBeLazy;
			for (const [ancestor, indexes] of parentInfo.ancestors) {
				const own = info.ancestors.get(ancestor) ?? new Set<number>();
				for (const index of indexes) own.add(index);
				info.ancestors.set(ancestor, own);
			}
		}
		if (info.canBeLazy) {
			for (const [ancestor, indexes] of info.ancestors) {
				if (inspect(ancestor).canBeLazy) continue;
				if (!ancestor.function!.shortCircuit!.sharedArguments && indexes.size > 1) {
					info.canBeLazy = false;
					break;
				}
			}
		}
		return info;
	};
	nodes.forEach(inspect);

	const collect = (children: readonly ActionNode[], force: boolean): boolean => {
		let found = false;
		for (const child of children) {
			if (lazy.has(child)) {
				found = true;
				continue;
			}
			if (!infos.get(child)?.canBeLazy) continue;
			if (child.kind === "alias") found = collect(child.children, force) || found;
			else if (child.kind === "function") {
				const inner = collect(child.children, force);
				if (force || inner || !isCheap(child)) {
					found = true;
					lazy.add(child);
				}
			}
		}
		return found;
	};
	for (const node of shortCircuits) collect(node.children, mode === "force_enable" || Boolean(node.function!.shortCircuit!.force));
	return lazy;
}

/** Whether computing the function for all rows is better than for some. */
function isCheap({ function: definition, children }: ActionNode): boolean {
	const { cheap = false } = definition!;
	return typeof cheap === "boolean" ? cheap : cheap(children.map(({ type, constant }) => ({ type, isConst: constant !== undefined })));
}

/** A lambda, as {@link lambdaFunction} makes it. */
export interface LambdaFunction extends FunctionDefinition {
	readonly body: ActionsDag;
}

export function isLambda(definition: FunctionDefinition | undefined): definition is LambdaFunction {
	return definition !== undefined && "body" in definition;
}

/** A lambda as a function of the columns that it captures. Its value is a {@link ColumnFunction}. */
export function lambdaFunction(
	body: ActionsDag,
	parameters: readonly NameAndType[],
	captured: readonly NameAndType[],
	name: string,
	type: DataType,
): LambdaFunction {
	const result = body.outputs[0]!;
	checkTemporaryColumns(body);
	let compiled: CompiledActions | undefined;
	return {
		name,
		body,
		ownNulls: true,
		ownLowCardinality: true,
		ownConstants: true,
		foldable: false,
		cheap: true,
		returnType: () => type,
		execute(args, _resultType, rows) {
			compiled ??= new CompiledActions(body, [...captured, ...parameters]);
			const actions = compiled;
			return new ColumnFunction(rows, args, parameters.length, result.type, (inner, size) => {
				return actions.run(
					inner.map((arg) => arg.column),
					size,
				).columns[0]!;
			});
		},
	};
}
