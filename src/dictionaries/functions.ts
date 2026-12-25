import { type Column, ColumnConst, ColumnNullable, ColumnTuple, ColumnVector } from "../columns/index.ts";
import { DbError } from "../common/errors.ts";
import { computedWhere, isLazy } from "../functions/core/lazy.ts";
import { selectRows } from "../functions/core/select.ts";
import {
	type Argument,
	type ArgumentInfo,
	constantValue,
	type FunctionContext,
	type FunctionDefinition,
	registerFunctions,
} from "../functions/function.ts";
import { castColumn } from "../interpreter/cast.ts";
import { QueryContext } from "../interpreter/context.ts";
import {
	ArrayType,
	type DataType,
	DateTimeType,
	isInteger,
	isNullable,
	isTuple,
	makeNullable,
	parseType,
	removeNullable,
	TupleType,
	types,
} from "../types/index.ts";
import type { Dictionary } from "./dictionary.ts";
import type { DictionaryAttribute } from "./structure.ts";

function illegal(message: string): never {
	throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", message);
}

function wrongCount(message: string): never {
	throw new DbError("NUMBER_OF_ARGUMENTS_DOESNT_MATCH", message);
}

function wrongNumber(name: string, passed: number, expected: number): never {
	wrongCount(`Number of arguments for function ${name} doesn't match: passed ${passed} should be ${expected}`);
}

function queryOf(context: FunctionContext): QueryContext {
	if (context instanceof QueryContext) return context;
	throw new DbError("NOT_IMPLEMENTED", "There are no dictionaries here");
}

/** Name of the dictionary, which must be a constant. */
function dictionaryName(name: string, argument: ArgumentInfo | Argument): string {
	const value = constantValue(argument);
	if (typeof value === "string" && argument.type.id === "string") return value;
	return illegal(`Illegal type ${argument.type.name} of first argument of function ${name}, expected a const string.`);
}

/** Loads the dictionary if that is not done yet, by way of `NotReady`. */
function findDictionary(text: string, context: FunctionContext): Dictionary {
	const query = queryOf(context);
	const entry = query.engine.dictionaries.require(text, query.currentDatabase);
	if (!query.internal) query.engine.access?.checkDictionary?.(entry.id, query);
	return entry.get();
}

/** One name or a tuple of them. */
function attributeNames(name: string, argument: ArgumentInfo | Argument): string[] {
	const value = constantValue(argument);
	const { type } = argument;
	if (typeof value === "string" && type.id === "string") return [value];
	if (value === undefined || !isTuple(type)) {
		return illegal(
			`Illegal type ${type.name} of second argument of function ${name}, expected a const string or const tuple of const strings.`,
		);
	}
	const names = value as string[];
	if (names.length > 0 && type.elements.every(({ id }) => id === "string")) return names;
	return illegal(`The tuple second argument of function ${name} must contain multiple constant string columns`);
}

/** Splits the argument with the key into the parts of it. */
function keyParts(
	name: string,
	dictionary: Dictionary,
	{ column, type }: Argument,
): { columns: readonly Column[]; types: readonly DataType[] } {
	const { structure } = dictionary;
	const full = column.full();
	if (structure.id) return { columns: [full], types: [type] };
	if (isTuple(type)) return { columns: (full as ColumnTuple).elements, types: type.elements };
	if (structure.keyNames.length === 1) return { columns: [full], types: [type] };
	return illegal(
		`Third argument of function ${name} must be tuple when dictionary is complex and key contains more than 1 attribute.` +
			`Actual type ${type.name}.`,
	);
}

/** Values that take up to eight bytes and are whole numbers inside. */
const rangeTypes = /^(u?int(8|16|32|64)|bool|date|date32|datetime|enum8|enum16|ipv4|interval.*)$/;

/** The columns of a lookup in the types of the dictionary. */
function convertedKeys(name: string, dictionary: Dictionary, key: Argument, range: Argument | undefined, context: QueryContext): Column[] {
	if (range && !rangeTypes.test(range.type.id)) {
		const message = `Illegal type ${range.type.name} of fourth argument of function ${name} must be convertible to int64.`;
		throw new DbError("ILLEGAL_COLUMN", message);
	}
	const { columns, types: keyTypes } = keyParts(name, dictionary, key);
	const keys = dictionary.convertKeys(columns, keyTypes, context);
	if (range) keys.push(dictionary.convertRange(range.column.full(), range.type, context));
	return keys;
}

const maskColumn = (mask: Uint8Array): Column => new ColumnVector("u8", mask);

/** What all functions have in common that look into dictionaries. */
const common = { category: "External dictionaries", deterministic: false } as const;

function hasKeys(name: string, args: readonly Argument[], context: FunctionContext): Uint8Array {
	const query = queryOf(context);
	const dictionary = findDictionary(dictionaryName(name, args[0]!), context);
	if (dictionary.hasRange && args.length !== 3) {
		wrongCount(`Wrong argument count for function ${name} when dictionary has key type range`);
	}
	return dictionary.hasKeys(convertedKeys(name, dictionary, args[1]!, dictionary.hasRange ? args[2] : undefined, query), query);
}

const dictHas: FunctionDefinition = {
	...common,
	name: "dict_has",
	constantArguments: [0],
	returnType(args) {
		if (args.length < 2) wrongCount(`Wrong argument count for function ${this.name}`);
		const { type } = args[0]!;
		if (type.id !== "string") illegal(`Illegal type ${type.name} of first argument of function ${this.name}, expected a string`);
		return types.uint8;
	},
	execute(args, resultType, rows, context) {
		return rows === 0 ? resultType.createColumn() : maskColumn(hasKeys(this.name, args, context));
	},
};

type GetMode = "get" | "or default" | "all";

/** The type of what was found, from the definition of the dictionary alone. */
function valueType(name: string, mode: GetMode, args: readonly ArgumentInfo[], context: FunctionContext): DataType {
	if (args.length < 3) wrongCount(`Wrong argument count for function ${name}`);
	const query = queryOf(context);
	const text = dictionaryName(name, args[0]!);
	const names = attributeNames(name, args[1]!);
	const structure = query.engine.dictionaries.structureOf(text, query.currentDatabase);
	let found: DataType[] = names.map((attribute) => structure.attribute(attribute).type);
	const hasNullKey = isNullable(args[2]!.type);
	if (mode === "all") {
		if (hasNullKey) throw new DbError("UNSUPPORTED_METHOD", `Function ${name} does not support nullable keys`);
		found = found.map((type) => new ArrayType(type));
	}
	if (found.length === 1) return hasNullKey ? makeNullable(found[0]!) : found[0]!;
	if (hasNullKey) {
		throw new DbError("UNSUPPORTED_METHOD", `Function ${name} support nullable key only for single dictionary attribute`);
	}
	return new TupleType(found, names);
}

/** Values that stand in for keys that are not there, one column for each attribute. */
function defaultColumns(name: string, argument: Argument, count: number, resultType: DataType, context: QueryContext): readonly Column[] {
	const column = castColumn(argument.column.full(), argument.type, resultType, context, "accurate");
	if (count === 1) return [column];
	if (!(column instanceof ColumnTuple)) return illegal(`Wrong argument for function ${name} default values column must be tuple`);
	if (column.elements.length === count) return column.elements;
	return illegal(`Wrong argument for function ${name} default values tuple column must contain same column size as requested attributes`);
}

/** Makes the values for missing keys only if there are any. */
function lazyLookup(
	name: string,
	dictionary: Dictionary,
	names: readonly string[],
	keys: readonly Column[],
	argument: Argument,
	resultType: DataType,
	context: QueryContext,
): Column[] {
	const { values, missing } = dictionary.valuesAndMissing(names, keys, context);
	const count = missing.reduce((sum, one) => sum + one, 0);
	const defaults = defaultColumns(name, computedWhere(argument, missing, count), names.length, resultType, context);
	if (count === 0) return values;
	const isWrapped = isNullable(resultType);
	return values.map((column, i) => {
		const value = isWrapped && !(column instanceof ColumnNullable) ? new ColumnNullable(column, new Uint8Array(column.size)) : column;
		return selectRows(missing, [value, defaults[i]!], missing.length);
	});
}

function lookUp(
	name: string,
	mode: GetMode,
	args: readonly Argument[],
	resultType: DataType,
	rows: number,
	context: FunctionContext,
): Column {
	const query = queryOf(context);
	const names = attributeNames(name, args[1]!);
	const dictionary = findDictionary(dictionaryName(name, args[0]!), context);
	let next = 3;
	const range = dictionary.hasRange ? args[next++] : undefined;
	if (dictionary.hasRange && !range) wrongNumber(name, args.length, args.length + 1);
	const last = mode === "get" ? undefined : args[next];
	if (mode === "or default" && !last) wrongNumber(name, args.length, args.length + 1);
	if (last) next++;
	if (next < args.length) wrongNumber(name, args.length, next);

	const { column, type } = args[2]!;
	const nestedType = removeNullable(type);
	if (nestedType.id === "nothing") return new ColumnConst(resultType.defaults(1), rows);
	const full = column.full();
	const nulls = full instanceof ColumnNullable ? full.nulls : undefined;
	const key = { ...args[2]!, type: nestedType, column: full instanceof ColumnNullable ? full.nested : column };
	const keys = convertedKeys(name, dictionary, key, range, query);

	if (mode === "all") {
		const limit = last && constantValue(last);
		if (last && (limit === undefined || !isInteger(last.type))) {
			illegal(`Illegal type ${last.type.name} of fourth argument of function ${name}. Expected const unsigned integer.`);
		}
		throw dictionary.cannot("getColumnAllValues");
	}
	let values: Column[];
	if (last && isLazy(last.column)) values = lazyLookup(name, dictionary, names, keys, last, resultType, query);
	else {
		const defaults = last && defaultColumns(name, last, names.length, resultType, query);
		values = dictionary.values(names, keys, defaults, query);
	}
	if (names.length > 1) return new ColumnTuple(values, rows);
	return nulls ? withNulls(values[0]!, nulls) : values[0]!;
}

/** Makes rows null whose mask is not zero. */
function withNulls(column: Column, nulls: Uint8Array): Column {
	if (!(column instanceof ColumnNullable)) return new ColumnNullable(column.full(), nulls);
	return new ColumnNullable(
		column.nested,
		column.nulls.map((one, row) => one | nulls[row]!),
	);
}

/** Only the values for missing keys are put off. */
const lastIsLazy = { alwaysComputed: (argument: number, count: number) => argument !== count - 1 };

function defineGet(name: string, mode: GetMode): FunctionDefinition {
	return {
		...common,
		name,
		ownNulls: true,
		constantArguments: mode === "all" ? [0, 1, 3] : [0, 1],
		...(mode === "or default" && { shortCircuit: lastIsLazy }),
		returnType: (args, context) => valueType(name, mode, args, context),
		execute: (args, resultType, rows, context) =>
			rows === 0 ? resultType.createColumn() : lookUp(name, mode, args, resultType, rows, context),
	};
}

/** `dict_get_uint8` and so on, which only work for attributes of that type. */
function defineTypedGet(suffix: string, mode: GetMode): FunctionDefinition {
	const name = `dict_get_${suffix}${mode === "get" ? "" : "_or_default"}`;
	return {
		...common,
		name,
		constantArguments: [0, 1],
		returnType: () => (suffix === "datetime" ? new DateTimeType() : parseType(suffix)),
		execute(args, resultType, rows, context) {
			const infos = args.map(({ column, ...rest }) => ({ ...rest, constant: column instanceof ColumnConst ? column.data : undefined }));
			const found = valueType(name, mode, infos, context);
			if (!found.equals(resultType)) {
				const message = `Function ${name} dictionary attribute has different type ${found.name} expected ${resultType.name}`;
				throw new DbError("TYPE_MISMATCH", message);
			}
			return rows === 0 ? resultType.createColumn() : lookUp(name, mode, args, resultType, rows, context);
		},
	};
}

const getOrNull: FunctionDefinition = {
	...common,
	name: "dict_get_or_null",
	ownNulls: true,
	constantArguments: [0, 1],
	returnType(args, context) {
		const type = valueType("dict_get", "get", args, context);
		return isTuple(type) ? new TupleType(type.elements.map(makeNullable), type.names) : makeNullable(type);
	},
	execute(args, resultType, rows, context) {
		if (rows === 0) return resultType.createColumn();
		const missing = hasKeys("dict_has", [args[0]!, ...args.slice(2)], context).map((one) => 1 - one);
		const type = isTuple(resultType) ? resultType : removeNullable(resultType);
		const column = lookUp("dict_get", "get", args, type, rows, context).full();
		if (!(column instanceof ColumnTuple)) return withNulls(column, missing);
		return new ColumnTuple(
			column.elements.map((element) => withNulls(element, missing)),
			rows,
		);
	},
};

/** The attribute with the parent. */
function hierarchyOf(name: string, argument: ArgumentInfo | Argument, context: FunctionContext): [Dictionary, DictionaryAttribute] {
	const dictionary = findDictionary(dictionaryName(name, argument), context);
	dictionary.checkHierarchy();
	return [dictionary, dictionary.structure.hierarchy!];
}

function treeKey({ column, type }: Argument, { type: parentType }: DictionaryAttribute, context: FunctionContext): Column {
	return castColumn(column.full(), type, removeNullable(parentType), queryOf(context), "accurate");
}

const getHierarchy: FunctionDefinition = {
	...common,
	name: "dict_get_hierarchy",
	arity: 2,
	constantArguments: [0],
	injective: true,
	returnType(args, context) {
		return new ArrayType(removeNullable(hierarchyOf(this.name, args[0]!, context)[1].type));
	},
	execute(args, resultType, rows, context) {
		if (rows === 0) return resultType.createColumn();
		const [dictionary, attribute] = hierarchyOf(this.name, args[0]!, context);
		return dictionary.ancestors(treeKey(args[1]!, attribute, context), queryOf(context));
	},
};

const isIn: FunctionDefinition = {
	...common,
	name: "dict_is_in",
	arity: 3,
	constantArguments: [0],
	returnType(args) {
		const { type } = args[0]!;
		if (type.id === "string") return types.uint8;
		return illegal(`Illegal type of first argument of function ${this.name}. Expected string. Actual type ${type.name}`);
	},
	execute(args, resultType, rows, context) {
		if (rows === 0) return resultType.createColumn();
		const [dictionary, attribute] = hierarchyOf(this.name, args[0]!, context);
		const [key, parent] = [treeKey(args[1]!, attribute, context), treeKey(args[2]!, attribute, context)];
		return maskColumn(dictionary.isIn(key, parent, queryOf(context)));
	},
};

/** `level` is how far below the key the result is if there is no argument for it; 0 stands for all levels. */
function defineDescendants(name: string, arity: number | undefined, level: number): FunctionDefinition {
	function levelOf(argument: ArgumentInfo | Argument | undefined): number {
		if (!argument) return level;
		const value = constantValue(argument);
		if (value !== undefined && Number(value) >= 0) return Number(value);
		return illegal(`Illegal type of third argument of function ${name}. Expected const unsigned integer.`);
	}
	return {
		...common,
		name,
		...(arity !== undefined && { arity }),
		constantArguments: [0, 2],
		returnType(args, context) {
			const [dictionary, , depth] = args;
			if (args.length < 2 || args.length > 3) {
				wrongCount(`Illegal arguments size of function ${name}. Expects 2 or 3 arguments size. Actual size ${args.length}`);
			}
			if (dictionary!.type.id !== "string") {
				illegal(`Illegal type of first argument of function ${name}. Expected const String. Actual type ${dictionary!.type.name}`);
			}
			if (depth && !isInteger(depth.type)) {
				illegal(`Illegal type of third argument of function ${name}. Expected const unsigned integer. Actual type ${depth.type.name}`);
			}
			const type = new ArrayType(removeNullable(hierarchyOf(name, dictionary!, context)[1].type));
			levelOf(depth);
			return type;
		},
		execute(args, resultType, rows, context) {
			if (rows === 0) return resultType.createColumn();
			const [dictionary, attribute] = hierarchyOf(name, args[0]!, context);
			return dictionary.descendants(treeKey(args[1]!, attribute, context), levelOf(args[2]), queryOf(context));
		},
	};
}

const typedSuffixes = "uint8 uint16 uint32 uint64 int8 int16 int32 int64 float32 float64 date datetime uuid ipv4 ipv6 string".split(" ");

const definitions = [
	dictHas,
	defineGet("dict_get", "get"),
	defineGet("dict_get_or_default", "or default"),
	defineGet("dict_get_all", "all"),
	getOrNull,
	...typedSuffixes.flatMap((suffix) => [defineTypedGet(suffix, "get"), defineTypedGet(suffix, "or default")]),
	getHierarchy,
	isIn,
	defineDescendants("dict_get_children", 2, 1),
	defineDescendants("dict_get_descendants", undefined, 0),
];
registerFunctions(...definitions.map((definition) => ({ ...definition, anyCase: true })));
