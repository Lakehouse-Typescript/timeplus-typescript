import type { Column, Value } from "../../../columns/index.ts";
import { ColumnTuple } from "../../../columns/index.ts";
import type { Block } from "../../../common/block.ts";
import type { ByteReader, ByteWriter } from "../../../common/bytes.ts";
import { DbError } from "../../../common/errors.ts";
import type { ActionsDag } from "../../../interpreter/actions.ts";
import { castColumn } from "../../../interpreter/cast.ts";
import type { QueryContext } from "../../../interpreter/context.ts";
import { convertValue } from "../../../interpreter/convert-value.ts";
import type { PreparedSet } from "../../../interpreter/set.ts";
import { type DataType, isArray, isDecimal, isTuple, TupleType } from "../../../types/index.ts";
import type { IndexDescription } from "../../table.ts";
import {
	buildCondition,
	CAN_BE_TRUE,
	constantOf,
	constantTruth,
	type FilterNode,
	filterNode,
	IndexSets,
	invert,
	isUseless,
	judge,
	outcome,
} from "../filter-tree.ts";
import { wholeNumber } from "../values.ts";
import { BloomFilter, chooseFilter, HashSet, hashValues, valueType } from "./bloom-filter.ts";
import type { IndexAggregator, IndexCondition, SkipIndex } from "./index.ts";

/** One filter for each expression. */
export type BloomGranule = readonly BloomFilter[];

interface Size {
	readonly bitsPerRow: number;
	readonly functions: number;
}

class BloomAggregator implements IndexAggregator {
	readonly #description: IndexDescription;
	readonly #size: Size;
	readonly #hashes: readonly HashSet[];
	empty = true;

	constructor(description: IndexDescription, size: Size) {
		this.#description = description;
		this.#size = size;
		this.#hashes = description.names.map(() => new HashSet());
	}

	update(block: Block, start: number, rows: number): void {
		this.#description.names.forEach((name, i) => {
			const { column, type } = block.find(name)!;
			const hashes = hashValues(type, column, start, start + rows);
			const set = this.#hashes[i]!;
			for (let at = 0; at < hashes.length; at += 2) set.add(hashes[at]!, hashes[at + 1]!);
		});
		if (rows > 0) this.empty = false;
	}

	write(output: ByteWriter): void {
		const { bitsPerRow, functions } = this.#size;
		// All filters have the size that the column with the most values needs.
		const values = Math.max(...this.#hashes.map(({ size }) => size));
		output.varUInt(values);
		for (const hashes of this.#hashes) {
			const filter = new BloomFilter(new Uint8Array(Math.ceil((bitsPerRow * values) / 8)));
			hashes.forEach((low, top) => {
				filter.addHash(low, top, functions);
			});
			output.append(filter.bytes);
		}
	}
}

/** Values that rows must have, as hashes. */
interface BloomAtom {
	negated: boolean;
	/** All of the values must be there, not just one. */
	all: boolean;
	/** Each of these must match. */
	readonly wanted: { readonly filter: number; readonly hashes: Int32Array }[];
	/** Nothing is known about the function. */
	unknown: boolean;
}

function matches(granule: BloomGranule, { wanted, all }: BloomAtom, functions: number): boolean {
	return wanted.every(({ filter, hashes }) => {
		for (let i = 0; i < hashes.length; i += 2) {
			if (granule[filter]!.hasHash(hashes[i]!, hashes[i + 1]!, functions) !== all) return !all;
		}
		return all;
	});
}

const valueFunctions = new Set(["equals", "not_equals", "has", "map_contains", "index_of", "has_any", "has_all"]);
const setFunctions = new Set(["in", "global_in", "not_in", "global_not_in"]);

/** Looks for conditions that the filters can answer. */
class BloomConditionBuilder {
	readonly #names: readonly string[];
	readonly #types: readonly DataType[];
	readonly #sets: IndexSets;
	readonly #context: QueryContext;

	constructor({ names, types }: IndexDescription, sets: IndexSets, context: QueryContext) {
		this.#names = names;
		this.#types = types;
		this.#sets = sets;
		this.#context = context;
	}

	atom(node: FilterNode): BloomAtom | boolean | undefined {
		const truth = constantTruth(node);
		if (truth !== undefined) return truth;
		const atom: BloomAtom = { negated: false, all: false, wanted: [], unknown: true };
		return this.#visit(node, atom) && !atom.unknown ? atom : undefined;
	}

	/** Conditions may be inside of others, as in `index_of(a, 1) > 0`. */
	#visit(node: FilterNode, atom: BloomAtom, parent?: FilterNode): boolean {
		if (node.kind !== "function") return false;
		const { args } = node;
		const name = node.function!;
		let isUseful = false;
		for (const arg of args) if (this.#visit(arg, atom, node)) isUseful = true;
		if (args.length !== 2) return false;
		const [left, right] = args as [FilterNode, FilterNode];
		if (/^(global_)?(not_)?(null_)?in$/.test(name)) return this.#visitIn(name, left, right, atom) || isUseful;
		if (!valueFunctions.has(name)) return isUseful;
		const onRight = constantOf(right);
		const constant = onRight ?? constantOf(left);
		if (!constant) return isUseful;
		return this.#compare(name, onRight ? left : right, constant.type, constant.value, atom, parent) || isUseful;
	}

	#visitIn(name: string, left: FilterNode, right: FilterNode, atom: BloomAtom): boolean {
		const set = right.set && this.#sets.get(right.set);
		const elements = set?.elements;
		if (!set || !elements) return false;
		const single = elements.length === 1;
		const type = single ? set.types[0]! : new TupleType([...set.types]);
		return this.#in(name, left, set, type, single ? elements[0]! : new ColumnTuple([...elements]), atom);
	}

	#want(atom: BloomAtom, filter: number, type: DataType, column: Column): void {
		atom.wanted.push({ filter, hashes: hashValues(type, column, 0, column.size) });
	}

	#in(name: string, key: FilterNode, set: PreparedSet | undefined, type: DataType, column: Column, atom: BloomAtom): boolean {
		const isSupported = setFunctions.has(name);
		const position = this.#names.indexOf(key.name);
		if (position >= 0) {
			const target = this.#types[position]!;
			this.#want(atom, position, target, castColumn(column, type, target, this.#context));
		} else if (isTuple(type) && column instanceof ColumnTuple && key.function === "tuple_cast") {
			if (type.elements.length !== key.args.length) {
				throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", `Illegal types of arguments of function ${name}`);
			}
			const found = key.args.map((arg, i) => this.#in(name, arg, undefined, type.elements[i]!, column.elements[i]!, atom));
			return found.includes(true);
		} else if (key.function === "array_element") {
			// A key that a map does not have gives the default value, so that says nothing.
			if (!set || set.contains([type.columnOf([type.defaultValue()])], 1)[0]) return false;
			const map = key.args[0]!.name;
			const keys = this.#names.indexOf(`map_keys(${map})`);
			const values = this.#names.indexOf(`map_values(${map})`);
			if (keys >= 0) {
				const constant = constantOf(key.args[1]!);
				if (!constant) return false;
				this.#wantValue(atom, keys, valueType(this.#types[keys]!), constant.value);
			} else if (values >= 0) {
				const { nested } = this.#types[values] as DataType & { nested: DataType };
				this.#want(atom, values, nested, castColumn(column, type, nested, this.#context));
			} else return false;
		} else return false;
		if (isSupported) {
			atom.unknown = false;
			atom.negated = name.includes("not_");
			atom.all = false;
		}
		return true;
	}

	#wantValue(atom: BloomAtom, filter: number, type: DataType, value: Value): void {
		this.#want(atom, filter, type, type.columnOf([value]));
	}

	/** Takes a value that must be there, after turning it into the type of the values of the index. */
	#wantConverted(atom: BloomAtom, filter: number, type: DataType, value: Value, from: DataType): boolean {
		const target = valueType(type);
		const converted = convertValue(value, from, target);
		if (converted === null) return false;
		this.#wantValue(atom, filter, target, converted);
		return true;
	}

	#compare(name: string, key: FilterNode, type: DataType, value: Value, atom: BloomAtom, parent?: FilterNode): boolean {
		const become = (negated = false, all = false): void => {
			Object.assign(atom, { unknown: false, negated, all });
		};
		const position = this.#names.indexOf(key.name);
		if (position >= 0) {
			const indexType = this.#types[position]!;
			const needArray = (): void => {
				if (!isArray(indexType)) {
					throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", `First argument for function ${name} must be an array.`);
				}
			};
			if (name === "has" || name === "index_of") {
				needArray();
				if (name === "index_of" && !meansThatIndexIsFound(parent)) return true;
				become();
				return this.#wantConverted(atom, position, indexType, value, type);
			}
			if (name === "has_any" || name === "has_all") {
				needArray();
				if (!isArray(type)) throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", `Second argument for function ${name} must be an array.`);
				const target = valueType(indexType);
				const values: Value[] = [];
				for (const element of value as Value[]) {
					if (element === null || isDecimal(type.nested)) return false;
					const converted = convertValue(element, type.nested, target);
					if (converted === null) return false;
					values.push(converted);
				}
				become(false, name === "has_all");
				this.#want(atom, position, target, target.columnOf(values));
				return true;
			}
			if (isArray(indexType)) {
				const message = "An array type of bloom_filter supports only has(), indexOf(), and hasAny() functions.";
				throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", message);
			}
			become(name !== "equals");
			return this.#wantConverted(atom, position, indexType, value, type);
		}
		if (name === "map_contains" || name === "has") {
			const keys = this.#names.indexOf(`map_keys(${key.name})`);
			if (keys < 0) return false;
			become();
			return this.#wantConverted(atom, keys, this.#types[keys]!, value, type);
		}
		if (isTuple(type) && key.function === "tuple_cast") {
			if (type.elements.length !== key.args.length) {
				throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", `Illegal types of arguments of function ${name}`);
			}
			const found = key.args.map((arg, i) => this.#compare(name, arg, type.elements[i]!, (value as Value[])[i]!, atom, key));
			return found.includes(true);
		}
		if (key.function !== "array_element" || (name !== "equals" && name !== "not_equals")) return false;
		if (type.columnOf([value]).isDefaultAt(0)) return false;
		const map = key.args[0]!.name;
		const keys = this.#names.indexOf(`map_keys(${map})`);
		const values = this.#names.indexOf(`map_values(${map})`);
		const wanted = keys >= 0 ? constantOf(key.args[1]!)?.value : value;
		if (wanted === undefined || (keys < 0 && values < 0)) return false;
		become(name !== "equals");
		const filter = keys >= 0 ? keys : values;
		this.#wantValue(atom, filter, valueType(this.#types[filter]!), wanted);
		return true;
	}
}

/** True if a condition around `index_of(a, x)` is only met by arrays that have the value. */
function meansThatIndexIsFound(parent: FilterNode | undefined): boolean {
	if (!parent) return true;
	const { function: name, args } = parent;
	if (name === "and") return true;
	if (args.length !== 2) return false;
	const reversed = constantOf(args[0]!);
	const constant = reversed ?? constantOf(args[1]!);
	if (!constant || typeof constant.value === "string" || constant.value === null || typeof constant.value === "object") return false;
	const value = Number(constant.value);
	if (name === "equals") return value !== 0;
	if (name === (reversed ? "less" : "greater")) return value >= 0;
	return name === (reversed ? "less_or_equals" : "greater_or_equals") && value > 0;
}

class BloomIndex implements SkipIndex<BloomGranule> {
	readonly description: IndexDescription;
	readonly formats = [{ extension: ".idx", version: 1 }];
	readonly #size: Size;

	constructor(description: IndexDescription) {
		this.description = description;
		const [mistakes] = description.arguments;
		const chance = mistakes?.type === "float64" ? mistakes.value : Number(wholeNumber(mistakes));
		this.#size = chooseFilter(mistakes ? Math.min(1, Math.max(chance, 0)) : 0.025);
	}

	aggregator(): IndexAggregator {
		return new BloomAggregator(this.description, this.#size);
	}

	read(input: ByteReader): BloomGranule {
		const size = Math.ceil((this.#size.bitsPerRow * input.varUInt()) / 8);
		return this.description.names.map(() => new BloomFilter(input.take(size).slice()));
	}

	async condition(filter: ActionsDag, context: QueryContext): Promise<IndexCondition<BloomGranule>> {
		const sets = new IndexSets(context);
		const condition = await sets.build(() => {
			const builder = new BloomConditionBuilder(this.description, sets, context);
			return buildCondition(filterNode(filter.outputs[0]!), (node) => builder.atom(node));
		});
		const { functions } = this.#size;
		const mayBeTrue = (granule: BloomGranule): boolean =>
			(judge(condition, (atom) => {
				const result = outcome(matches(granule, atom, functions), true);
				return atom.negated ? invert(result) : result;
			}) &
				CAN_BE_TRUE) !==
			0;
		return { useless: isUseless(condition), check: (granules) => granules.map(mayBeTrue) };
	}
}

export const makeBloomIndex = (description: IndexDescription): SkipIndex<BloomGranule> => new BloomIndex(description);

const unsupported = /^(date32|ipv4|ipv6|json|dynamic|variant|interval|map|tuple|nothing|aggregate_function|decimal\d+)$/;

export function validateBloomIndex(description: IndexDescription, attach: boolean): void {
	if (description.types.length === 0) throw new DbError("INCORRECT_QUERY", "Index must have columns.");
	for (const type of description.types) {
		if (unsupported.test(valueType(type).id)) {
			throw new DbError("ILLEGAL_COLUMN", `Unexpected type ${type.name} of bloom filter index.`);
		}
	}
	if (attach) return;
	const [mistakes] = description.arguments;
	if (description.arguments.length > 1) {
		throw new DbError("NUMBER_OF_ARGUMENTS_DOESNT_MATCH", "BloomFilter index cannot have more than one parameter.");
	}
	if (mistakes && !(mistakes.type === "float64" && mistakes.value >= 0 && mistakes.value <= 1)) {
		throw new DbError("BAD_ARGUMENTS", "The BloomFilter false positive must be a double number between 0 and 1.");
	}
}
