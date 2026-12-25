import { type Column, ColumnLowCardinality, ColumnNullable, ColumnVector, concatColumns } from "../../../columns/index.ts";
import type { Block, Header } from "../../../common/block.ts";
import type { ByteReader, ByteWriter } from "../../../common/bytes.ts";
import { DbError } from "../../../common/errors.ts";
import { type ActionNode, ActionsDag, CompiledActions } from "../../../interpreter/actions.ts";
import type { QueryContext } from "../../../interpreter/context.ts";
import { createKeySet, type KeySet } from "../../../interpreter/key-set.ts";
import { countMask } from "../../../processors/filter.ts";
import { getSerialization } from "../../../serialization/index.ts";
import type { IndexDescription } from "../../table.ts";
import { Range } from "../fields.ts";
import {
	atomsOf,
	buildCondition,
	CAN_BE_FALSE,
	CAN_BE_TRUE,
	type Condition,
	constantTruth,
	type FilterNode,
	filterNode,
	IndexSets,
	judge,
} from "../filter-tree.ts";
import { extremes } from "../minmax.ts";
import { storageFormat, wholeNumber } from "../values.ts";
import type { IndexAggregator, IndexCondition, SkipIndex } from "./index.ts";
import { rangeCondition } from "./min-max.ts";

/** The different values of some expressions. Nothing if there were too many. */
export interface SetGranule {
	readonly rows: number;
	readonly columns: readonly Column[];
	readonly ranges: readonly Range[];
}

const plain = (column: Column): Column => {
	const full = column.full();
	return full instanceof ColumnLowCardinality ? full.decode() : full;
};

class SetAggregator implements IndexAggregator {
	readonly #description: IndexDescription;
	readonly #mostRows: number;
	readonly #parts: Column[][];
	#keys: KeySet | undefined;

	constructor(description: IndexDescription, mostRows: number) {
		this.#description = description;
		this.#mostRows = mostRows;
		this.#parts = description.names.map(() => []);
	}

	get #size(): number {
		return this.#keys?.size ?? 0;
	}

	get #isFull(): boolean {
		return this.#mostRows !== 0 && this.#size > this.#mostRows;
	}

	get empty(): boolean {
		return this.#size === 0;
	}

	update(block: Block, start: number, rows: number): void {
		if (this.#isFull) return;
		const columns = this.#description.names.map((name) =>
			block
				.find(name)!
				.column.slice(start, start + rows)
				.full(),
		);
		const values = columns.map(plain);
		this.#keys ??= createKeySet(values);
		const before = this.#size;
		const added = new Uint8Array(rows);
		this.#keys.insert(values, rows, undefined, added);
		if (this.#size === before) return;
		const count = countMask(added);
		columns.forEach((column, i) => {
			this.#parts[i]!.push(column.filter(added, count));
		});
	}

	write(output: ByteWriter): void {
		const rows = this.#isFull ? 0 : this.#size;
		output.u64(BigInt(rows));
		if (rows === 0) return;
		const options = {
			stream: () => output,
			format: storageFormat,
			native: false,
			dictionaryLimit: 0,
			singleDictionary: false,
		};
		this.#parts.forEach((parts, i) => {
			const column = concatColumns(parts);
			const serialization = getSerialization(this.#description.types[i]!);
			const state = serialization.writePrefix(column, [], options);
			serialization.writeBulk(column, 0, rows, [], options, state);
			serialization.writeSuffix([], options, state);
		});
	}
}

/** Finds out whether the values can say anything about the condition. Collects the sets that are in it. */
function isUselessFor(names: readonly string[], node: FilterNode, sets: FilterNode[], insideOfAtom = false): boolean {
	if (node.kind === "set") {
		sets.push(node);
		return false;
	}
	if (node.constant) return !insideOfAtom && constantTruth(node) !== false;
	if (names.includes(node.name)) return false;
	if (node.kind !== "function") return true;
	const name = node.function!;
	const isOperator = name === "and" || name === "or" || name === "not" || name === "index_hint";
	const parts = node.args.map((arg) => isUselessFor(names, arg, sets, insideOfAtom || !isOperator));
	return name === "and" || name === "index_hint" ? !parts.includes(false) : parts.includes(true);
}

/** Puts a part of a condition into a graph whose inputs are the columns of the index. Undefined if it needs other columns. */
function rebuild(node: FilterNode, dag: ActionsDag, keys: ReadonlyMap<string, ActionNode>): ActionNode | undefined {
	if (node.kind === "set") return dag.addConstant(node.name, node.type, node.setColumn!);
	if (node.constant) return dag.addConstant(node.name, node.type, node.constant);
	const key = keys.get(node.name);
	if (key || node.kind !== "function") return key;
	const args: ActionNode[] = [];
	for (const arg of node.args) {
		const result = rebuild(arg, dag, keys);
		if (!result) return undefined;
		args.push(result);
	}
	return dag.addFunction(node.definition!, args);
}

/** Bytes that are not 0 where a condition is met. */
function truths(column: Column): Uint8Array | undefined {
	const values = plain(column);
	const nested = values instanceof ColumnNullable ? values.nested : values;
	return nested instanceof ColumnVector && nested.kind === "u8" ? (nested.data as Uint8Array) : undefined;
}

class SetIndex implements SkipIndex<SetGranule> {
	readonly description: IndexDescription;
	readonly formats = [{ extension: ".idx", version: 1 }];
	readonly #mostRows: number;

	constructor(description: IndexDescription) {
		this.description = description;
		this.#mostRows = Number(wholeNumber(description.arguments[0]));
	}

	aggregator(): IndexAggregator {
		return new SetAggregator(this.description, this.#mostRows);
	}

	read(input: ByteReader): SetGranule {
		const rows = Number(input.u64());
		if (rows === 0) return { rows, columns: [], ranges: [] };
		const options = { stream: () => input, format: storageFormat, native: false, continuous: false };
		const columns = this.description.types.map((type) => {
			const serialization = getSerialization(type);
			const state = serialization.readPrefix([], options);
			return serialization.readBulk(rows, [], options, state);
		});
		return { rows, columns, ranges: columns.map((column) => Range.closed(...extremes(column))) };
	}

	async condition(filter: ActionsDag, context: QueryContext): Promise<IndexCondition<SetGranule>> {
		const { names, types } = this.description;
		const useless = { useless: true, check: (granules: readonly SetGranule[]) => granules.map(() => true) };
		const root = filterNode(filter.outputs[0]!);
		const nodes: FilterNode[] = [];
		if (isUselessFor(names, root, nodes)) return useless;
		const sets = new IndexSets(context);
		const known = await sets.build(() => nodes.map(({ set }) => sets.get(set!)));
		if (known.includes(undefined)) return useless;

		const header: Header = names.map((name, i) => ({ name, type: types[i]! }));
		const dag = new ActionsDag(context, header);
		const keys = new Map(dag.inputs.map((node) => [node.name, node]));
		const condition = buildCondition(root, (node) => constantTruth(node) ?? rebuild(node, dag, keys));
		const atoms = [...new Set(atomsOf(condition))];
		dag.outputs = atoms;
		const actions = new CompiledActions(dag, header);
		const ranges = await rangeCondition(this.description, filter, context);

		return {
			useless: false,
			check: (granules) => {
				const passed = granules.map(({ rows, ranges: values }) => rows === 0 || (ranges.checkRanges(values) & CAN_BE_TRUE) !== 0);
				const chosen = granules.filter(({ rows }, i) => rows > 0 && passed[i]);
				if (chosen.length === 0) return passed;
				const total = chosen.reduce((sum, { rows }) => sum + rows, 0);
				const columns = names.map((_, i) => concatColumns(chosen.map((granule) => granule.columns[i]!)));
				const results = actions.run(columns, total).columns;
				const values = new Map(atoms.map((atom, i) => [atom, truths(results[i]!)]));
				let row = 0;
				granules.forEach(({ rows }, i) => {
					if (rows === 0 || !passed[i]) return;
					passed[i] = isMetByAny(condition, values, row, row + rows);
					row += rows;
				});
				return passed;
			},
		};
	}
}

function isMetByAny(
	condition: Condition<ActionNode>,
	values: ReadonlyMap<ActionNode, Uint8Array | undefined>,
	start: number,
	end: number,
): boolean {
	for (let row = start; row < end; row++) {
		const result = judge(condition, (atom) => {
			const known = values.get(atom);
			if (!known) return CAN_BE_TRUE | CAN_BE_FALSE;
			return known[row] !== 0 ? CAN_BE_TRUE : CAN_BE_FALSE;
		});
		if ((result & CAN_BE_TRUE) !== 0) return true;
	}
	return false;
}

export const makeSetIndex = (description: IndexDescription): SkipIndex<SetGranule> => new SetIndex(description);

export function validateSetIndex({ arguments: list }: IndexDescription): void {
	if (list.length !== 1) throw new DbError("INCORRECT_QUERY", "Set index must have exactly one argument.");
	if (list[0]!.type !== "uint64") throw new DbError("INCORRECT_QUERY", "Set index argument must be positive integer.");
}
