import { type Column, ColumnConst, ColumnString } from "../../columns/index.ts";
import { DbError } from "../../common/errors.ts";
import type { CastMode } from "../../interpreter/cast.ts";
import { type DataType, isNullable, makeNullable, parseType } from "../../types/index.ts";
import type { ArgumentInfo, FunctionDefinition } from "../function.ts";
import { type Conversion, Converter } from "./convert.ts";
import { conversionMonotonicity } from "./convert-monotonicity.ts";
import { register } from "./define.ts";
import { dumpStructure } from "./structure.ts";

export { type CastMode, castColumn } from "../../interpreter/cast.ts";

/** The type that the second argument names. */
function targetType(name: string, args: readonly ArgumentInfo[]): DataType {
	const { constant, type } = args[1]!;
	const text = constant instanceof ColumnConst ? constant.data : constant;
	if (!text) {
		throw new DbError(
			"ILLEGAL_TYPE_OF_ARGUMENT",
			`Second argument to ${name} must be a constant string describing type. Instead there is non-constant column of type ${type.name}`,
		);
	}
	if (!(text instanceof ColumnString)) {
		throw new DbError(
			"ILLEGAL_TYPE_OF_ARGUMENT",
			`Second argument to ${name} must be a constant string describing type. Instead there is a column with the following structure: ${dumpStructure(new ColumnConst(text, 1), type)}`,
		);
	}
	return parseType(text.get(0) as string);
}

/** `keepsNull` is for functions that people call: a setting makes their result nullable if the argument is. */
function cast(name: string, mode: CastMode, keepsNull: boolean): FunctionDefinition {
	return {
		name,
		arity: 2,
		constantArguments: [1],
		ownNulls: true,
		ownDynamic: true,
		ownLowCardinality: true,
		returnType(args, context) {
			const type = targetType(name, args);
			if (mode === "accurate_or_null") return makeNullable(type);
			const isKept = keepsNull && isNullable(args[0]!.type) && type.canBeNullable && context.settings.bool("cast_keep_nullable");
			return isKept ? makeNullable(type) : type;
		},
		execute([source], to, rows, context) {
			const from = source!.type;
			const convert = planned(mode, from, to, context.call, () => new Converter(mode, context).plan(from, to));
			return convert(source!.column, rows);
		},
		monotonicity: (type, left, right, args) => {
			const text = args[1]?.constant;
			return text ? conversionMonotonicity(type, parseType(text.get(0) as string), left, right) : undefined;
		},
	};
}

/** Keeps the plan of a call for the blocks that follow. */
function planned(mode: CastMode, from: DataType, to: DataType, call: Map<string, unknown> | undefined, plan: () => Conversion): Conversion {
	if (!call) return plan();
	const key = `cast ${mode} ${from.name} ${to.name}`;
	let conversion = call.get(key) as Conversion | undefined;
	if (!conversion) {
		conversion = plan();
		call.set(key, conversion);
	}
	return conversion;
}

register(
	cast("cast", "cast", true),
	cast("_cast", "cast", false),
	cast("accurate_cast", "accurate", true),
	cast("accurate_cast_or_null", "accurate_or_null", true),
);

/** What a constant column of a type looks like when it is used as an argument. */
export const constantOf = (type: DataType, value: Parameters<DataType["constant"]>[0]): Column => type.constant(value, 1);
