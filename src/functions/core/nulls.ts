import { type Column, ColumnConst, ColumnLowCardinality, ColumnNullable, ColumnVector } from "../../columns/index.ts";
import { DbError } from "../../common/errors.ts";
import {
	type DataType,
	getLeastSupertype,
	isDecimal,
	isLowCardinality,
	isNullable,
	LowCardinalityType,
	makeNullable,
	NullableType,
	removeNullable,
	types,
} from "../../types/index.ts";
import type { Argument, FunctionDefinition } from "../function.ts";
import { castColumn } from "./cast.ts";
import { argument, callFunction, dataOf, register } from "./define.ts";
import { numberShape } from "./numbers.ts";

const onlyNull = (type: DataType) => isNullable(type) && type.onlyNull;

/** 1 for each row that is null; `undefined` if the column has no way to hold null. */
export function nullMap(column: Column): Uint8Array | undefined {
	if (column instanceof ColumnConst) {
		const nulls = nullMap(column.data);
		return nulls && new Uint8Array(column.size).fill(nulls[0]!);
	}
	if (column instanceof ColumnNullable) return column.nulls;
	if (column instanceof ColumnLowCardinality) {
		const nulls = nullMap(column.dictionary);
		if (!nulls) return undefined;
		const map = new Uint8Array(column.size);
		for (let row = 0; row < map.length; row++) map[row] = nulls[column.indexes[row]!]!;
		return map;
	}
	if (column.kind !== "variant" && column.kind !== "dynamic") return undefined;
	const map = new Uint8Array(column.size);
	for (let row = 0; row < map.length; row++) map[row] = column.isNullAt(row) ? 1 : 0;
	return map;
}

/** `is_null` and `is_not_null`. */
function nullTest(name: string, whenNull: 0 | 1): FunctionDefinition {
	return {
		name,
		arity: 1,
		ownNulls: true,
		ownLowCardinality: true,
		cheap: true,
		returnType: () => types.bool,
		execute([arg], _resultType, rows) {
			const nulls = nullMap(arg!.column);
			if (!nulls) return new ColumnConst(ColumnVector.of("u8", [1 - whenNull]), rows);
			if (whenNull === 1) return new ColumnVector("u8", nulls);
			const data = new Uint8Array(rows);
			for (let row = 0; row < rows; row++) data[row] = nulls[row]! ^ 1;
			return new ColumnVector("u8", data);
		},
	};
}

const isNullableFunction: FunctionDefinition = {
	name: "is_nullable",
	arity: 1,
	ownNulls: true,
	ownLowCardinality: true,
	ownConstants: true,
	cheap: true,
	returnType: () => types.uint8,
	execute([arg], _resultType, rows) {
		const { type } = arg!;
		const nullable = isNullable(isLowCardinality(type) ? type.nested : type);
		return new ColumnConst(ColumnVector.of("u8", [nullable ? 1 : 0]), rows);
	},
};

const assumeNotNull: FunctionDefinition = {
	name: "assume_not_null",
	arity: 1,
	ownNulls: true,
	cheap: true,
	returnType: ([arg]) => removeNullable(arg!.type),
	execute([arg]) {
		const { type, column } = arg!;
		if (onlyNull(type)) {
			if (column.isConst) throw new DbError("ILLEGAL_COLUMN", "Cannot create non-empty column with type Nothing");
			throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", "Cannot create column of type nothing");
		}
		return withoutNulls(column);
	},
};

/** The values of a nullable column; null becomes whatever stands below it. */
export function withoutNulls(column: Column): Column {
	const data = dataOf(column);
	if (!(data instanceof ColumnNullable)) return column;
	return column.isConst ? new ColumnConst(data.nested, column.size) : data.nested;
}

/** Unlike {@link makeNullable}, refuses types that cannot be nullable, such as variant, which holds null anyway. */
function nullableOf(type: DataType): DataType {
	return isNullable(type) ? type : new NullableType(type);
}

const toNullable: FunctionDefinition = {
	name: "to_nullable",
	arity: 1,
	ownNulls: true,
	ownLowCardinality: true,
	cheap: true,
	returnType([arg]) {
		const { type } = arg!;
		return isLowCardinality(type) ? new LowCardinalityType(nullableOf(type.nested)) : nullableOf(type);
	},
	execute([arg], resultType, rows, context) {
		const { column, type } = arg!;
		if (isLowCardinality(type)) return castColumn(column, type, resultType, context);
		return isNullable(type) ? column : new ColumnNullable(column, new Uint8Array(rows));
	},
};

const ifNull: FunctionDefinition = {
	name: "if_null",
	arity: 2,
	ownNulls: true,
	cheap: true,
	returnType(args) {
		const [value, otherwise] = args.map(({ type }) => type) as [DataType, DataType];
		if (onlyNull(value)) return otherwise;
		return isNullable(value) ? getLeastSupertype([removeNullable(value), otherwise]) : value;
	},
	execute([value, otherwise], _resultType, rows, context) {
		if (onlyNull(value!.type)) return otherwise!.column;
		if (!isNullable(value!.type)) return value!.column;
		return callFunction("if", [...presentValue(value!, rows), otherwise!], rows, context).column;
	},
};

/** The pair of a condition that a value is there and the value itself. */
function presentValue(value: Argument, rows: number): Argument[] {
	const data = dataOf(value.column) as ColumnNullable;
	const present = data.nulls.map((isNull) => isNull ^ 1);
	const condition = new ColumnVector("u8", present);
	return [
		argument(types.bool, value.column.isConst ? new ColumnConst(condition, rows) : condition),
		argument(removeNullable(value.type), withoutNulls(value.column)),
	];
}

const nullIf: FunctionDefinition = {
	name: "null_if",
	arity: 2,
	ownNulls: true,
	cheap: true,
	returnType: ([arg]) => nullableOf(arg!.type),
	execute(args, resultType, rows, context) {
		// If the condition were constant as well, the value would not be kept under the null.
		const sides = args.every(({ column }) => column.isConst) ? args.map((arg) => ({ ...arg, column: arg.column.full() })) : args;
		const equal = callFunction("equals", sides, rows, context);
		const nothing = argument(resultType, resultType.constant(null, rows));
		const { type, column } = callFunction("if", [equal, nothing, sides[0]!], rows, context);
		// If the other side is always null, the value comes back as it is.
		return type.equals(resultType) ? column : castColumn(column, type, resultType, context);
	},
};

/** The arguments that can matter: none that is always null, and nothing after one that is never null. */
function relevant<A extends { readonly type: DataType }>(args: readonly A[]): A[] {
	const list: A[] = [];
	for (const arg of args) {
		if (onlyNull(arg.type)) continue;
		list.push(arg);
		if (!isNullable(arg.type)) break;
	}
	return list;
}

const coalesce: FunctionDefinition = {
	name: "coalesce",
	ownNulls: true,
	cheap: true,
	returnType(args) {
		const kept = relevant(args).map(({ type }, i, list) => (i + 1 === list.length ? type : removeNullable(type)));
		if (kept.length === 0) return makeNullable(types.nothing);
		if (kept.length === 1) return kept[0]!;
		const common = getLeastSupertype(kept);
		return isNullable(kept.at(-1)!) ? common : removeNullable(common);
	},
	execute(args, resultType, rows, context) {
		const kept = relevant(args);
		if (kept.length === 0) return resultType.constant(null, rows);
		if (kept.length === 1) return kept[0]!.column;
		const last = kept.pop()!;
		const pairs = kept.flatMap((arg) => presentValue(arg, rows));
		const { column } = callFunction(pairs.length === 2 ? "if" : "multi_if", [...pairs, last], rows, context);
		return isNullable(resultType) ? column : withoutNulls(column);
	},
};

const isZeroOrNull: FunctionDefinition = {
	name: "is_zero_or_null",
	arity: 1,
	ownNulls: true,
	cheap: true,
	returnType([arg]) {
		const { type } = arg!;
		const isDecimalNumber = isDecimal(removeNullable(type));
		if (!removeNullable(type).isNumber && removeNullable(type).id !== "bool" && !isDecimalNumber) {
			throw new DbError("BAD_ARGUMENTS", "The argument of function is_zero_or_null must have simple numeric type, possibly nullable");
		}
		if (isDecimalNumber || numberShape(removeNullable(type))!.bytes > 8) {
			throw new DbError("ILLEGAL_COLUMN", "The argument of function is_zero_or_null must have simple numeric type, possibly nullable");
		}
		return types.bool;
	},
	execute([arg], _resultType, rows) {
		const { column } = arg!;
		const nulls = nullMap(column);
		const values = column instanceof ColumnNullable ? column.nested : column;
		const data = new Uint8Array(rows);
		for (let row = 0; row < rows; row++) data[row] = nulls?.[row] || values.isDefaultAt(row) ? 1 : 0;
		return new ColumnVector("u8", data);
	},
};

register(
	nullTest("is_null", 1),
	nullTest("is_not_null", 0),
	isNullableFunction,
	assumeNotNull,
	toNullable,
	ifNull,
	nullIf,
	coalesce,
	isZeroOrNull,
);
