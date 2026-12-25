import { ColumnLowCardinality, ColumnVector, type Value } from "../../columns/index.ts";
import { DbError } from "../../common/errors.ts";
import {
	type DataType,
	isDecimal,
	isEnum,
	isInteger,
	isLowCardinality,
	LowCardinalityType,
	maxDecimalPrecision,
	parseType,
	removeNullable,
	types,
} from "../../types/index.ts";
import { dataOf, register } from "../core/define.ts";
import { bigintReader } from "../core/numbers.ts";
import { columnTypeName, dumpStructure } from "../core/structure.ts";
import type { Argument, ArgumentInfo, FunctionDefinition } from "../function.ts";

/** Functions about columns and types rather than about values. */

/** The function sees its arguments as they are. */
export const asTheyAre = { ownNulls: true, ownLowCardinality: true, ownConstants: true } as const;

/** A function whose result depends on the type of the argument only. */
function aboutType(
	name: string,
	resultType: FunctionDefinition["returnType"],
	valueOf: (type: DataType) => Value,
	more: Partial<FunctionDefinition> = {},
): FunctionDefinition {
	return {
		name,
		arity: 1,
		...asTheyAre,
		cheap: true,
		returnType: resultType,
		execute: ([arg], type, rows) => type.constant(valueOf(arg!.type), rows),
		constantResult: ([arg], type) => type.constant(valueOf(arg!.type), 1),
		...more,
	};
}

function sizeOfEnum(type: DataType): number {
	if (!isEnum(type)) throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", "The argument for function get_size_of_enum_type must be enum");
	return type.values.length;
}

register(
	{
		name: "materialize",
		foldable: false,
		arity: 1,
		...asTheyAre,
		cheap: true,
		injective: true,
		returnType: ([arg]) => arg!.type,
		execute: ([arg]) => arg!.column.full(),
	},
	{
		name: "identity",
		arity: 1,
		...asTheyAre,
		cheap: true,
		foldable: false,
		returnType: ([arg]) => arg!.type,
		execute: ([arg]) => arg!.column,
	},
	{
		name: "ignore",
		...asTheyAre,
		cheap: true,
		foldable: false,
		returnType: () => types.uint8,
		execute: (_args, type, rows) => type.constant(0, rows),
	},
	{
		name: "index_hint",
		...asTheyAre,
		cheap: true,
		foldable: false,
		returnType: () => types.uint8,
		execute: (_args, type, rows) => type.constant(1, rows),
	},
	{
		name: "is_constant",
		arity: 1,
		...asTheyAre,
		cheap: true,
		returnType: () => types.bool,
		execute: ([arg], _type, rows) => new ColumnVector("u8", new Uint8Array(rows).fill(arg!.column.isConst ? 1 : 0)),
	},
	aboutType(
		"to_type_name",
		() => types.string,
		(type) => type.name,
	),
	{
		...aboutType(
			"to_column_type_name",
			() => types.string,
			(type) => columnTypeName(type),
		),
		execute([arg], type, rows) {
			const name = columnTypeName(arg!.type);
			return type.constant(arg!.column.isConst ? `const(${name})` : name, rows);
		},
	},
	{
		name: "dump_column_structure",
		foldable: false,
		arity: 1,
		...asTheyAre,
		returnType: () => types.string,
		execute([arg], type, rows) {
			const { column, type: argumentType } = arg!;
			return type.constant(`${argumentType.name}, ${dumpStructure(column, argumentType)}`, rows).full();
		},
	},
	aboutType(
		"default_value_of_argument_type",
		([arg]) => arg!.type,
		(type) => type.defaultValue(),
	),
	{
		name: "default_value_of_type_name",
		arity: 1,
		...asTheyAre,
		returnType([arg]) {
			const { type, constant: name } = arg!;
			if (type.id === "string" && name) return parseType(name.get(0) as string);
			throw new DbError("ILLEGAL_COLUMN", "The argument of function default_value_of_type_name must be a constant string describing type.");
		},
		execute: (_args, type, rows) => type.constant(type.defaultValue(), rows),
	},
	aboutType(
		"get_size_of_enum_type",
		([arg]) => {
			sizeOfEnum(arg!.type);
			return arg!.type.id === "enum8" ? types.uint8 : types.uint16;
		},
		sizeOfEnum,
		{ ownLowCardinality: false },
	),
);

/** The entries of a dictionary in the order of Proton: null if there can be one, the default value, the others as they came. */
function dictionaryOrder(column: ColumnLowCardinality, type: LowCardinalityType): { numbers: Uint32Array; values: Value[] } {
	const { dictionary } = column;
	const plain = removeNullable(type.nested);
	const first = plain === type.nested ? [plain.defaultValue()] : [null, plain.defaultValue()];
	const known = new Map<Value, number>(first.map((value, i) => [value, i]));
	const numbers = Uint32Array.from({ length: dictionary.size }, (_, row) => {
		const value = dictionary.get(row);
		let number = known.get(value);
		if (number === undefined) known.set(value, (number = known.size));
		return number;
	});
	return { numbers, values: [...known.keys()] };
}

function dictionaryType(name: string, [arg]: readonly ArgumentInfo[]): LowCardinalityType {
	if (isLowCardinality(arg!.type)) return arg!.type;
	throw new DbError(
		"ILLEGAL_TYPE_OF_ARGUMENT",
		`First first argument of function ${name} must be ColumnLowCardinality, but got ${arg!.type.name}`,
	);
}

register(
	{
		name: "to_low_cardinality",
		arity: 1,
		ownNulls: true,
		ownLowCardinality: true,
		returnType: ([arg]) => (isLowCardinality(arg!.type) ? arg!.type : new LowCardinalityType(arg!.type)),
		execute: ([arg]) => (isLowCardinality(arg!.type) ? arg!.column : ColumnLowCardinality.encode(arg!.column.full())),
	},
	{
		name: "low_cardinality_indices",
		arity: 1,
		ownNulls: true,
		ownLowCardinality: true,
		returnType(args) {
			dictionaryType("low_cardinality_indices", args);
			return types.uint64;
		},
		execute([arg], _type, rows) {
			const column = dataOf(arg!.column) as ColumnLowCardinality;
			const { numbers } = dictionaryOrder(column, arg!.type as LowCardinalityType);
			const words = new Uint32Array(2 * rows);
			for (let row = 0; row < rows; row++) words[2 * row] = numbers[column.indexes[row]!]!;
			return new ColumnVector("u64", new BigUint64Array(words.buffer));
		},
	},
	{
		name: "low_cardinality_keys",
		arity: 1,
		ownNulls: true,
		ownLowCardinality: true,
		returnType: (args) => dictionaryType("low_cardinality_keys", args).nested,
		execute([arg], type, rows) {
			const { values } = dictionaryOrder(dataOf(arg!.column) as ColumnLowCardinality, arg!.type as LowCardinalityType);
			return type.columnOf(Array.from({ length: rows }, (_, row) => (row < values.length ? values[row]! : type.defaultValue())));
		},
	},
);

function illegalType(name: string, type: DataType): DbError {
	return new DbError("ILLEGAL_TYPE_OF_ARGUMENT", `Illegal type ${type.name} of argument of function ${name}`);
}

/** Runs a test on the integers below decimals or on integers. */
function eachInteger({ column }: Argument, rows: number, compute: (value: bigint) => number): ColumnVector {
	const read = bigintReader(column);
	const out = new Uint8Array(rows);
	for (let row = 0; row < rows; row++) out[row] = compute(read(row));
	return new ColumnVector("u8", out);
}

const magnitude = (value: bigint) => (value < 0n ? -value : value);

register(
	{
		name: "is_decimal_overflow",
		dynamicResult: types.uint8,
		returnType(args) {
			const name = "is_decimal_overflow";
			if (args.length < 1 || args.length > 2) {
				throw new DbError(
					"NUMBER_OF_ARGUMENTS_DOESNT_MATCH",
					`Number of arguments for function ${name} doesn't match: passed ${args.length}, should be 1 or 2.`,
				);
			}
			const [value, precision] = args;
			if (!isDecimal(value!.type)) throw illegalType(name, value!.type);
			if (precision && precision.type.id !== "uint8") throw illegalType(name, precision.type);
			return types.bool;
		},
		execute([value, precision], _type, rows) {
			if (precision && !precision.column.isConst && rows > 0) {
				throw new DbError(
					"ILLEGAL_TYPE_OF_ARGUMENT",
					"Second argument for function is_decimal_overflow must be constant uint8: precision.",
				);
			}
			const { type } = value!;
			if (!isDecimal(type)) throw illegalType("is_decimal_overflow", type);
			if (rows === 0) return new ColumnVector("u8", new Uint8Array(0));
			const digits = precision ? Number(precision.column.get(0)) : type.precision;
			if (digits > maxDecimalPrecision[type.id]) return new ColumnVector("u8", new Uint8Array(rows));
			const limit = 10n ** BigInt(digits);
			return eachInteger(value!, rows, (number) => (magnitude(number) >= limit ? 1 : 0));
		},
	},
	{
		name: "count_digits",
		arity: 1,
		dynamicResult: types.uint8,
		returnType([arg]) {
			if (!isInteger(arg!.type) && !isDecimal(arg!.type)) throw illegalType("count_digits", arg!.type);
			return types.uint8;
		},
		execute: ([arg], _type, rows) => eachInteger(arg!, rows, (value) => (value === 0n ? 0 : magnitude(value).toString().length)),
	},
);
