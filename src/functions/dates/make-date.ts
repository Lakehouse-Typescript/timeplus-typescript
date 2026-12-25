import { ColumnVector } from "../../columns/index.ts";
import { ticksPerSecond } from "../../common/date-text.ts";
import { epochIndex, indexOfDate, maxYear, minYear } from "../../common/days.ts";
import { DbError } from "../../common/errors.ts";
import type { TimeZone } from "../../common/time-zone.ts";
import { type DataType, DateTime64Type, DateTimeType, isDecimal, isFloat, isStringOrFixedString, types } from "../../types/index.ts";
import { convertNumbers, fromScaled } from "../core/convert-numbers.ts";
import { dataOf, register } from "../core/define.ts";
import { type Argument, type ArgumentInfo, constantValue, type FunctionDefinition } from "../function.ts";
import { isWholeNumber, putTicks, typeZone } from "./moments.ts";

const isNumber = (type: DataType) => isWholeNumber(type) || isFloat(type) || isDecimal(type);

const partNames = ["year", "month", "day", "hour", "minute", "second"] as const;

function checkParts(name: string, args: readonly ArgumentInfo[], count: number, optional: number): void {
	if (args.length < count || args.length > count + optional) {
		throw new DbError(
			"NUMBER_OF_ARGUMENTS_DOESNT_MATCH",
			`Function ${name} requires ${count} to ${count + optional} arguments, but ${args.length} given`,
		);
	}
	for (let i = 0; i < count; i++) if (!isNumber(args[i]!.type)) wrongArgument(name, partNames[i]!, "a number");
}

function wrongArgument(name: string, argument: string, what: string): never {
	throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", `Argument '${argument}' for function ${name} must be ${what}`);
}

function zoneName(name: string, arg: ArgumentInfo | undefined): string {
	if (!arg) return "";
	const zone = constantValue(arg);
	return isStringOrFixedString(arg.type) && zone !== undefined ? (zone as string) : wrongArgument(name, "timezone", "const string");
}

/** Reads numbers of any type as floats. */
function floatsOf({ column, type }: Argument, kind: "f32" | "f64", rows: number): Float32Array | Float64Array {
	const source = dataOf(column);
	const floats = isDecimal(type) ? fromScaled(source, type, kind, source.size) : convertNumbers(source, kind, source.size);
	const { data } = floats as ColumnVector;
	return (column.isConst ? new Float64Array(rows).fill(Number(data[0])) : data) as Float64Array;
}

/** A date as one number that grows with it. */
const dateKey = (year: number, month: number, day: number) => (Math.trunc(year) * 16 + Math.trunc(month)) * 32 + Math.trunc(day);

function defineMakeDate(name: string, type: DataType, [firstYear, lastYear]: readonly [number, number], last: number): FunctionDefinition {
	return {
		name,
		arity: 3,
		returnType(args) {
			checkParts(name, args, 3, 0);
			return type;
		},
		execute(args, _type, rows) {
			const [years, months, days] = args.map((arg) => floatsOf(arg, "f32", rows)) as [Float32Array, Float32Array, Float32Array];
			const result = type.id === "date" ? new Uint16Array(rows) : new Int32Array(rows);
			for (let row = 0; row < rows; row++) {
				const year = years[row]!;
				const month = months[row]!;
				const day = days[row]!;
				if (!(year >= firstYear && year <= lastYear && month >= 1 && month <= 12 && day >= 1 && day <= 31)) continue;
				if (dateKey(year, month, day) > last) continue;
				result[row] = indexOfDate(Math.trunc(year), Math.trunc(month), Math.trunc(day)) - epochIndex;
			}
			return new ColumnVector(type.id === "date" ? "u16" : "i32", result);
		},
	};
}

/** Seconds since 1970 for each row. What is not a time gives the first one there is, and years that are too late the last. */
function timesOf(args: readonly Argument[], zone: TimeZone, rows: number): { times: Float64Array; first: number; last: number } {
	const parts = partNames.map((_, i) => floatsOf(args[i]!, "f32", rows));
	const [years, months, days, hours, minutes, seconds] = parts as [Float32Array, ...Float32Array[]] as Float32Array[];
	const first = zone.makeTime(minYear - 1, 1, 1, 0, 0, 0);
	const last = zone.makeTime(maxYear + 1, 1, 1, 23, 59, 59);
	const times = new Float64Array(rows);
	for (let row = 0; row < rows; row++) {
		const year = years![row]!;
		const month = months![row]!;
		const day = days![row]!;
		const hour = hours![row]!;
		const minute = minutes![row]!;
		const second = seconds![row]!;
		// Hours, minutes and seconds may have any two digits, as when a time is read from text.
		const isClock = hour >= 0 && hour <= 99 && minute >= 0 && minute <= 99 && second >= 0 && second <= 99;
		if (!(isClock && year >= minYear && month >= 1 && month <= 12 && day >= 1 && day <= 31)) times[row] = first;
		else if (year > maxYear) times[row] = last;
		else {
			times[row] = zone.makeTime(
				Math.trunc(year),
				Math.trunc(month),
				Math.trunc(day),
				Math.trunc(hour),
				Math.trunc(minute),
				Math.trunc(second),
			);
		}
	}
	return { times, first, last };
}

const makeDateTime: FunctionDefinition = {
	name: "make_datetime",
	returnType(args) {
		checkParts("make_datetime", args, 6, 1);
		return new DateTimeType(zoneName("make_datetime", args[6]));
	},
	execute(args, type, rows) {
		const { times } = timesOf(args, typeZone(type), rows);
		return new ColumnVector(
			"u32",
			Uint32Array.from(times, (time) => Math.min(Math.max(time, 0), 0xffff_ffff)),
		);
	},
};

/** Digits after the point of a second. */
function precisionOf(name: string, arg: ArgumentInfo | undefined): number {
	if (!arg) return 3;
	const value = isNumber(arg.type) ? arg.constant : undefined;
	if (!value) wrongArgument(name, "precision", "constant number");
	const number = value.get(0) as number | bigint;
	const precision = typeof number === "bigint" ? number : Math.trunc(number);
	if (precision >= 0 && precision <= 9) return Number(precision);
	throw new DbError("ARGUMENT_OUT_OF_BOUND", `Argument 'precision' for function ${name} must be in range [0, 9]`);
}

/** So many seconds are fine as nanoseconds in 64 bits. */
const safeSeconds = 9_000_000_000;

const fits = (time: number, fraction: number, perSecond: number): boolean => {
	const ticks = BigInt(time) * BigInt(perSecond) + BigInt(fraction);
	return BigInt.asIntN(64, ticks) === ticks;
};

const makeDateTime64: FunctionDefinition = {
	name: "make_datetime64",
	returnType(args) {
		const name = "make_datetime64";
		checkParts(name, args, 6, 3);
		if (args[6] && !isNumber(args[6].type)) wrongArgument(name, "fraction", "a number");
		return new DateTime64Type(precisionOf(name, args[7]), zoneName(name, args[8]));
	},
	execute(args, type, rows) {
		const { scale } = type as DateTime64Type;
		const { times, first, last } = timesOf(args, typeZone(type), rows);
		const fractions = args[6] && floatsOf(args[6], "f64", rows);
		const result = new ColumnVector("i64", new BigInt64Array(rows));
		const perSecond = ticksPerSecond[scale]!;
		for (let row = 0; row < rows; row++) {
			let time = times[row]!;
			let fraction = 0;
			if (time === last) fraction = perSecond - 1;
			else if (time !== first && fractions) {
				fraction = Math.trunc(Math.min(Math.max(fractions[row]!, 0), perSecond - 1));
				if (Number.isNaN(fraction)) {
					time = first;
					fraction = 0;
				}
			}
			if (time < 0) fraction = -fraction;
			// Close to the end, floats are too coarse to tell.
			if (Math.abs(time) >= safeSeconds && !fits(time, fraction, perSecond)) throw new DbError("DECIMAL_OVERFLOW", "Decimal math overflow");
			putTicks(result.words, row, time, fraction, perSecond);
		}
		return result;
	},
};

register(
	defineMakeDate("make_date", types.date, [1970, 2149], dateKey(2149, 6, 6)),
	defineMakeDate("make_date32", types.date32, [minYear, maxYear], dateKey(maxYear, 12, 31)),
	makeDateTime,
	makeDateTime64,
);
