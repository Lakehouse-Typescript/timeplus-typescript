import { type Column, ColumnNullable } from "../../columns/index.ts";
import { DbError } from "../../common/errors.ts";
import {
	type DataType,
	DateTime64Type,
	DateTimeType,
	type DecimalId,
	DecimalType,
	FixedStringType,
	IntervalType,
	intervalUnits,
	isDateTime,
	isDateTime64,
	isDecimal,
	isInteger,
	isLowCardinality,
	isNullable,
	isStringOrFixedString,
	LowCardinalityType,
	makeNullable,
	NullableType,
	removeLowCardinality,
	removeNullable,
	types,
} from "../../types/index.ts";
import { type ArgumentDescription, checkArguments } from "../arguments.ts";
import { resultZone, zoneOf } from "../dates/moments.ts";
import { type Argument, type ArgumentInfo, constantValue, type FunctionContext, type FunctionDefinition } from "../function.ts";
import { Converter, convertValues, isOnlyNull } from "./convert.ts";
import { conversionMonotonicity } from "./convert-monotonicity.ts";
import { asNullable, convertSimple } from "./convert-simple.ts";
import { type DateParsing, explainError, type OnBadText, parseTexts, toFixedStrings, valuesToText } from "./convert-text.ts";
import { register } from "./define.ts";

/** The functions that are named after the type of their result, such as `to_int8`, `to_date_or_null` and `parse_datetime_best_effort`. */

const isSmallInteger = (type: DataType) => /^u?int(8|16|32|64)$/.test(type.id);
const isSmallUnsigned = (type: DataType) => /^uint(8|16|32|64)$/.test(type.id);
const isUnsignedInteger = (type: DataType) => type.id.startsWith("uint");
const isText = (type: DataType) => type.id === "string";

/** Which type a function makes: a fixed one, or one that depends on the arguments. */
type Target = DataType | "datetime" | "datetime64" | DecimalId;

const isDecimalId = (target: Target): target is DecimalId => typeof target === "string" && target.startsWith("decimal");

const largestScale = { decimal32: 9, decimal64: 18, decimal128: 38, decimal256: 76 };

function decimalType(id: DecimalId, scale: ArgumentInfo): DecimalType {
	const digits = scaleOf(scale);
	if (digits > largestScale[id]) throw new DbError("ARGUMENT_OUT_OF_BOUND", `Scale ${digits} is out of bounds`);
	return DecimalType.widest(id, digits);
}

function scaleOf(scale: ArgumentInfo): number {
	if (!isSmallUnsigned(scale.type)) {
		throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", `Illegal type of to_decimal() scale ${scale.type.name}`);
	}
	return Number(constantValue(scale));
}

const valueArgument: ArgumentDescription = { name: "Value" };
const scaleArgument: ArgumentDescription = { name: "scale", expected: "const integer", accepts: isSmallInteger, mustBeConstant: true };
const zoneArgument: ArgumentDescription = { name: "timezone", expected: "String", accepts: isText };

/** `to_datetime` with a scale gives `datetime64`. */
const hasScale = (name: string, target: Target, args: readonly { readonly type: DataType }[]): boolean =>
	target === "datetime64" ||
	(/^(to_datetime|parse_datetime_best_effort(_or_(zero|null))?)$/.test(name) &&
		((args.length === 2 && isUnsignedInteger(args[1]!.type)) || args.length === 3));

function timeWithScale(target: Target, scale: number, zone: string): DataType {
	return target === "datetime64" || scale !== 0 ? new DateTime64Type(scale, zone) : new DateTimeType(zone);
}

/** The type of the result of `to_<type>` for arguments that are not nullable. */
function resultOf(name: string, target: Target, args: readonly ArgumentInfo[]): DataType {
	const first = args[0]?.type;
	const isScaled = hasScale(name, target, args);
	const takesZone =
		name === "to_string"
			? first !== undefined && (isDateTime(first) || isDateTime64(first))
			: name === "to_unix_timestamp" || typeof target === "string" || target.id === "date" || target.id === "date32";
	const needed = isScaled || isDecimalId(target) ? [valueArgument, scaleArgument] : [valueArgument];
	checkArguments(name, args, needed, takesZone && !isDecimalId(target) ? [zoneArgument] : []);
	if (typeof target !== "string") return target;
	if (isDecimalId(target)) return decimalType(target, args[1]!);
	if (isScaled) return timeWithScale(target, Number(constantValue(args[1])) & 255, resultZone(args, 2));
	return new DateTimeType(resultZone(args, 1));
}

/** Text of times in time zones that are given row by row. */
function timesToText({ column, type }: Argument, zones: Column, rows: number): Column {
	const inZone = (zone: string, source: Column, count: number) => {
		if (zone === "") throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", "Provided time zone must be non-empty");
		return valuesToText(source, isDateTime64(type) ? new DateTime64Type(type.scale, zone) : new DateTimeType(zone), count);
	};
	if (zones.isConst) return inZone(zones.get(0) as string, column, rows);
	const rowsOf = new Map<string, number[]>();
	for (let row = 0; row < rows; row++) {
		const zone = zones.get(row) as string;
		const others = rowsOf.get(zone);
		if (others) others.push(row);
		else rowsOf.set(zone, [row]);
	}
	const texts = types.string.builder(rows);
	const places = new Int32Array(rows);
	for (const [zone, some] of rowsOf) {
		for (const [i, row] of some.entries()) places[row] = texts.size + i;
		texts.appendRange(inZone(zone, column.gather(Int32Array.from(some)), some.length), 0, some.length);
	}
	return texts.finish().gather(places);
}

/** Seconds since 1970 of times, or of their text. */
function toUnixTimes(args: readonly Argument[], rows: number, onBadText: OnBadText, context: FunctionContext): Column {
	const { type, column } = args[0]!;
	const { settings } = context;
	if (type.id === "date" || type.id === "date32") {
		throw new DbError("ILLEGAL_COLUMN", `Illegal type ${type.name} of first argument of function to_unix_timestamp`);
	}
	if (type.id !== "string")
		return convertSimple(column, type, types.uint32, rows, { settings, functionName: "to_unix_timestamp", onBadText });
	try {
		return parseTexts(column, new DateTimeType(zoneOf(args, 1).name), rows, onBadText, settings, "basic", types.uint32);
	} catch (error) {
		throw explainError(error, type, types.uint32);
	}
}

/** Numbers that a type is kept as, for questions about its order. */
const kept: Record<string, DataType | undefined> = {
	uuid: types.uint128,
	ipv6: types.uint128,
	ipv4: types.uint32,
	datetime64: new DateTimeType(),
};

function monotonicityFor(target: Target): FunctionDefinition["monotonicity"] {
	if (isDecimalId(target)) return undefined;
	if (typeof target !== "string" && target.id === "interval") return () => ({ increasing: true });
	const id = typeof target === "string" ? target : target.id;
	const to = kept[id] ?? (typeof target === "string" ? kept.datetime64! : target);
	return (type, left, right) => conversionMonotonicity(type, to, left, right);
}

/** A function that converts values of any type. Text that cannot be read is an error, or null if the argument is nullable. */
function converting(name: string, target: Target): FunctionDefinition {
	return {
		name,
		ownNulls: true,
		constantArguments: target === "datetime64" ? [2] : name === "to_string" ? [] : [1],
		injective: name === "to_string",
		// Numbers become dates and times without errors.
		cheap: ([value]) =>
			(target === "datetime" || target === types.date || target === types.date32) &&
			(value!.type.isNumber || value!.type.id === "bool" || isDecimal(value!.type)),
		monotonicity: monotonicityFor(target)!,
		returnType(args) {
			if (args.some(({ type }) => isOnlyNull(type))) return new NullableType(types.nothing);
			if (args.some(({ type }) => type.id === "nothing")) return types.nothing;
			const type = resultOf(
				name,
				target,
				args.map((arg) => (isNullable(arg.type) ? { ...arg, type: arg.type.nested } : arg)),
			);
			return args.some((arg) => isNullable(arg.type)) ? makeNullable(type) : type;
		},
		execute(args, resultType, rows, context) {
			if (isOnlyNull(resultType) || resultType.id === "nothing") return resultType.defaults(rows);
			const to = removeNullable(resultType);
			const [first, ...rest] = args as [Argument, ...Argument[]];
			const type = removeNullable(first.type);
			const isAddress = to.id === "ipv4" || to.id === "ipv6";
			const usesDefault = isAddress && context.settings.bool("cast_ipv4_ipv6_default_on_conversion_error");
			const onBadText = usesDefault ? "default" : isNullable(resultType) && !isDateTime64(to) ? "null" : "throw";
			const convert = (column: Column) => {
				const plain = [{ ...first, type, column }, ...rest];
				if (name === "to_unix_timestamp") return toUnixTimes(plain, rows, onBadText, context);
				if (name === "to_string" && rest[0] && type === first.type && isNullable(resultType)) {
					throw new DbError("LOGICAL_ERROR", "Unexpected return type from to_string. Expected Nullable. Got String");
				}
				if (name === "to_string" && rest[0]) return timesToText(plain[0]!, rest[0].column, rows);
				const isDay = to.id === "date" || to.id === "date32";
				const zone = isDay ? () => zoneOf(plain, 1) : undefined;
				return convertSimple(column, type, to, rows, { settings: context.settings, functionName: name, onBadText, zone });
			};
			const column = first.column.full();
			const result = column instanceof ColumnNullable ? convertValues(column, rows, convert) : convert(column);
			return isNullable(resultType) ? asNullable(result, rows) : result;
		},
	};
}

const textArgument: ArgumentDescription = { name: "string", expected: "string or fixed_string", accepts: isStringOrFixedString };
const precisionArgument: ArgumentDescription = {
	name: "precision",
	expected: "const uint8",
	accepts: (type) => type.id === "uint8",
	mustBeConstant: true,
};
const constantZoneArgument: ArgumentDescription = {
	name: "timezone",
	expected: "const string or fixed_string",
	accepts: isStringOrFixedString,
	mustBeConstant: true,
};

const wrongType = (type: DataType, position: string, name: string, more = "") =>
	new DbError("ILLEGAL_TYPE_OF_ARGUMENT", `Illegal type ${type.name} of ${position} argument of function ${name}${more}`);

const wrongCount = (name: string, passed: number, should: string) =>
	new DbError("NUMBER_OF_ARGUMENTS_DOESNT_MATCH", `Number of arguments for function ${name} doesn't match: passed ${passed}${should}`);

/** `to_time` takes a scale, a time zone or both. */
function typeOfToTime(name: string, args: readonly ArgumentInfo[]): DataType {
	if (args.length > 3) {
		const rest = "should be 1 or 2. Second argument only make sense for timezone (string) or scale (decimal).";
		throw wrongCount(name, args.length, ` , should be 1, 2 or 3, ${rest}`);
	}
	const [first, second, third] = args;
	if (!isStringOrFixedString(first!.type)) throw wrongType(first!.type, "first", name, " should take string argument.");
	if (!second) return new DateTime64Type(3);
	if (!third && isStringOrFixedString(second.type)) return new DateTime64Type(3, resultZone(args, 1));
	if (!isInteger(second.type)) throw wrongType(second.type, "2nd", name, ` should be ${third ? "" : "string or "}integer.`);
	if (third && !isStringOrFixedString(third.type)) throw wrongType(third.type, "2nd", name, " should be string or fixed_string.");
	return timeWithScale("datetime", scaleOf(second), resultZone(args, 2));
}

/** The type of functions that take nothing but text. */
function readResultOf(name: string, target: Target, args: readonly ArgumentInfo[]): DataType {
	if (name === "to_time" && args.length > 0) return typeOfToTime(name, args);
	if (hasScale(name, target, args)) {
		checkArguments(name, args, [textArgument], [precisionArgument, constantZoneArgument]);
		const scale = args[1] ? scaleOf(args[1]) : target === "datetime64" ? 3 : 0;
		return timeWithScale("datetime", scale, resultZone(args, 2));
	}
	const [text, second] = args;
	if (args.length < 1 || args.length > 2 || (isDecimalId(target) && args.length !== 2)) {
		const rest = "Second argument only make sense for datetime (time zone, optional) and decimal (scale).";
		throw wrongCount(name, args.length, `, should be 1 or 2. ${rest}`);
	}
	if (!isStringOrFixedString(text!.type)) {
		const hint = ". Conversion functions with postfix '_or_zero' or '_or_null' should take string argument";
		throw wrongType(text!.type, "first", name, /_or_(zero|null)$/.test(name) ? hint : "");
	}
	if (second) {
		if (target === "datetime") {
			if (!isText(second.type)) throw wrongType(second.type, "2nd", name);
		} else if (isDecimalId(target)) {
			if (!isInteger(second.type)) throw wrongType(second.type, "2nd", name);
			if (!second.constant) throw new DbError("ILLEGAL_COLUMN", `Second argument for function ${name} must be constant`);
		} else throw wrongCount(name, args.length, ", should be 1. Second argument makes sense only for datetime and decimal.");
	}
	if (typeof target !== "string") return target;
	return isDecimalId(target) ? decimalType(target, second!) : new DateTimeType(resultZone(args, 1));
}

/** A function that reads values from text. */
function reading(name: string, target: Target, onBad: OnBadText, parsing: DateParsing = "basic"): FunctionDefinition {
	return {
		name,
		constantArguments: [1],
		returnType(args) {
			const type = readResultOf(name, target, args);
			return onBad === "null" ? new NullableType(type) : type;
		},
		execute([text], resultType, rows, context) {
			return parseTexts(text!.column.full(), removeNullable(resultType), rows, onBad, context.settings, parsing);
		},
	};
}

/** Functions for one type of result: the usual one, and those that give zero or null for text that cannot be read. */
function family(id: string, target: Target): FunctionDefinition[] {
	return [converting(`to_${id}`, target), reading(`to_${id}_or_zero`, target, "default"), reading(`to_${id}_or_null`, target, "null")];
}

const plainTargets = [
	...["uint8", "uint16", "uint32", "uint64", "uint128", "uint256", "int8", "int16", "int32", "int64", "int128", "int256"],
	...["float32", "float64", "date", "date32", "uuid", "ipv4", "ipv6"],
] as const;
const decimalTargets: readonly DecimalId[] = ["decimal32", "decimal64", "decimal128", "decimal256"];

/** `parse_datetime_best_effort` and its variants: for 32 and 64 bits, with days in front of months or behind, and for bad text. */
const bestEffort = (["datetime", "datetime32", "datetime64"] as const).flatMap((id) =>
	["", "_us"].flatMap((order) => {
		if (id === "datetime32" && order === "_us") return [];
		const parsing = order === "_us" ? "best_effort_us" : "best_effort";
		const target = id === "datetime64" ? "datetime64" : "datetime";
		const start = `parse_${id}_best_effort${order}`;
		const all = [reading(start, target, "throw", parsing), reading(`${start}_or_null`, target, "null", parsing)];
		// The last one of 64 bits has a short name.
		const isShort = id === "datetime64" && order === "_us";
		return [...all, reading(isShort ? "to_time" : `${start}_or_zero`, target, "default", parsing)];
	}),
);

register(
	...plainTargets.flatMap((id) => family(id, types[id])),
	...decimalTargets.flatMap((id) => family(id, id)),
	...family("datetime", "datetime"),
	...family("datetime64", "datetime64"),
	converting("to_date16", types.date),
	converting("to_date32", types.date32),
	converting("date", types.date32),
	converting("to_datetime32", "datetime"),
	converting("to_int", types.int32),
	converting("to_float", types.float32),
	converting("to_decimal", "decimal32"),
	converting("to_string", types.string),
	converting("to_unix_timestamp", types.uint32),
	...intervalUnits.map((unit) => converting(`to_interval_${unit}`, new IntervalType(unit))),
	...bestEffort,
	{
		name: "to_fixed_string",
		arity: 2,
		injective: true,
		constantArguments: [1],
		returnType([text, width]) {
			const expected = !isUnsignedInteger(width!.type) ? "unsigned integer" : !width!.constant ? "constant" : undefined;
			if (expected) throw new DbError("ILLEGAL_COLUMN", `Second argument for function to_fixed_string must be ${expected}`);
			if (!isStringOrFixedString(text!.type)) {
				throw new DbError("NOT_IMPLEMENTED", "to_fixed_string is only implemented for types string and fixed_string");
			}
			return new FixedStringType(Number(constantValue(width)));
		},
		execute: ([text], type, rows) => toFixedStrings(text!.column.full(), (type as FixedStringType).width, rows),
	},
	{
		name: "to_bool",
		arity: 1,
		cheap: true,
		ownNulls: true,
		ownLowCardinality: true,
		returnType([value]) {
			const { type } = value!;
			const result = isNullable(removeLowCardinality(type)) ? new NullableType(types.bool) : types.bool;
			return isLowCardinality(type) ? new LowCardinalityType(result) : result;
		},
		execute([value], to, rows, context) {
			const { type, column } = value!;
			const converter = new Converter("cast", context);
			const { string, bool } = types;
			// Proton reads the empty string that every dictionary starts with, too, and fails.
			if (isLowCardinality(type) && !column.isConst && removeNullable(type.nested).id === "string") {
				converter.plan(string, bool)(string.defaults(1), 1);
			}
			return converter.plan(type, to)(column.full(), rows);
		},
	},
);
