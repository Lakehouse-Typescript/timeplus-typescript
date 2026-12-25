import { ColumnVector } from "../../columns/index.ts";
import {
	dayIndex,
	epochIndex,
	minYear,
	monthOf,
	monthStart,
	startOfMonth,
	startOfQuarter,
	startOfWeek,
	startOfYear,
	yearOf,
	yearStart,
} from "../../common/days.ts";
import { ticksPerSecond } from "../../common/date-text.ts";
import { DbError } from "../../common/errors.ts";
import type { TimeZone } from "../../common/time-zone.ts";
import {
	type DataType,
	DateTime64Type,
	DateTimeType,
	type IntervalUnit,
	intervalUnits,
	isDateTime64,
	isInterval,
	types,
} from "../../types/index.ts";
import { register } from "../core/define.ts";
import { type Argument, type ArgumentInfo, constantValue, type FunctionDefinition } from "../function.ts";
import { alwaysIncreasing } from "./extract.ts";
import {
	dayIndexesOf,
	dayIndexesOfSeconds,
	isDay,
	isUnsigned,
	type Seconds,
	secondsOfTicks,
	secondsOf,
	resultZone,
	zoneOf,
} from "./moments.ts";
import { roundSeconds, timesColumn } from "./round.ts";

/** Units for which the result is a `date`. */
const dayUnits: ReadonlySet<IntervalUnit> = new Set(["week", "month", "quarter", "year"]);
/** Digits after the point of a second that parts of a second have. */
const unitScale: Partial<Record<IntervalUnit, number>> = { millisecond: 3, microsecond: 6, nanosecond: 9 };

/** Rounds down to a multiple. Negative numbers are first made positive in 64 bits, as in Proton, and leave an odd remainder. */
function roundDown(value: number, multiple: bigint): number {
	if (value >= 0) return value - (multiple > value ? value : value % Number(multiple));
	const wide = BigInt.asUintN(64, BigInt(value));
	return Number(BigInt.asIntN(64, wide - (wide % multiple)));
}

/** Day of each row. Parts of a second before 1970 are cut off towards it. */
function daysOf(moment: Argument, zone: TimeZone): Int32Array {
	const { type, column } = moment;
	if (!isDateTime64(type)) return dayIndexesOf(moment, zone);
	return dayIndexesOfSeconds(secondsOfTicks(column, type.scale, true), zone);
}

/** The first day of a period of `count` weeks, months, quarters or years, for the day `index`. */
function dayPeriod(unit: IntervalUnit, count: bigint): (index: number) => number {
	if (unit === "week") {
		if (count === 1n) return startOfWeek;
		// 1970-01-05 was a Monday.
		const days = BigInt.asUintN(64, count * 7n);
		return (index) => roundDown(index - epochIndex - 4, days) + 4 + epochIndex;
	}
	if (unit === "year") {
		if (count === 1n) return startOfYear;
		return (index) => {
			const year = yearOf[index]!;
			const rounded = count > year ? 0 : year - (year % Number(count));
			return yearStart(Math.max(rounded, minYear));
		};
	}
	if (count === 1n) return unit === "month" ? startOfMonth : startOfQuarter;
	const months = Number(BigInt.asUintN(64, unit === "month" ? count : count * 3n));
	return (index) => {
		const month = (yearOf[index]! - minYear) * 12 + monthOf[index]! - 1;
		return monthStart[month - (month % months)]!;
	};
}

function roundDays(moment: Argument, unit: IntervalUnit, count: bigint, zone: TimeZone): ColumnVector {
	const indexes = daysOf(moment, zone);
	const unsigned = isUnsigned(moment.type);
	const start = dayPeriod(unit, count);
	const result = new Uint16Array(indexes.length);
	// Weeks since 1970 are not limited to that time.
	const limited = unsigned && !(unit === "week" && count !== 1n);
	for (let row = 0; row < indexes.length; row++) {
		const day = start(unsigned ? Math.max(indexes[row]!, epochIndex) : indexes[row]!) - epochIndex;
		result[row] = limited && day < 0 ? 0 : day;
	}
	return new ColumnVector("u16", result);
}

function roundToDays(moment: Argument, count: bigint, zone: TimeZone): Float64Array {
	const indexes = daysOf(moment, zone);
	const unsigned = moment.type.id === "datetime";
	const result = new Float64Array(indexes.length);
	for (let row = 0; row < indexes.length; row++) {
		const index = unsigned ? Math.max(indexes[row]!, epochIndex) : indexes[row]!;
		const day = count === 1n ? index : dayIndex(roundDown(index - epochIndex, count));
		result[row] = unsigned ? zone.dayStartSince1970(day) : zone.dayStart(day);
	}
	return result;
}

/** Rounds down to a number of hours since midnight on the clock. */
function roundToHours(times: Seconds, count: bigint, zone: TimeZone): Float64Array {
	const multiple = BigInt.asUintN(64, count * 3600n);
	const step = Number(multiple);
	return Float64Array.from(times, (time) => {
		const index = zone.dayAt(time);
		const start = zone.dayStart(index);
		const at = zone.changeTimeOn(index);
		const passed = time - start;
		if (passed < at) return start + roundDown(passed, multiple);
		const change = zone.changeOn(index);
		const clock = passed + change;
		const rounded = clock - (clock % step);
		// Not before the change if the clock was set back.
		return start + (rounded >= at ? Math.max(rounded - change, at) : rounded);
	});
}

function roundTimes(moment: Argument, unit: IntervalUnit, count: bigint, zone: TimeZone): Seconds {
	const unsigned = !isDateTime64(moment.type);
	const times = isDateTime64(moment.type) ? secondsOfTicks(moment.column, moment.type.scale, true) : secondsOf(moment);
	const seconds = unit === "second" ? count : count * 60n;
	if (unit === "hour" && count !== 1n) {
		const result = roundToHours(times, count, zone);
		return unsigned ? result.map((time) => Math.max(time, 0)) : result;
	}
	if (unit === "hour") return roundSeconds(times, 3600, zone.wholeHours, zone, unsigned);
	if (seconds === 1n) return times;
	if (seconds % 60n === 0n) return roundSeconds(times, Number(BigInt.asIntN(64, seconds)), zone.wholeMinutes, zone, unsigned);
	const result = roundSeconds(times, Number(seconds), zone.wholeHours, zone, unsigned);
	if (unsigned) return result;
	const calendarStart = zone.dayStart(0);
	for (let row = 0; row < times.length; row++) {
		const time = times[row]!;
		if (zone.wholeHours && time < 0) result[row] = roundDown(time + 1 - Number(seconds), seconds);
		else if (!zone.wholeHours && time < calendarStart) result[row] = calendarStart + roundDown(time - calendarStart, seconds);
	}
	return result;
}

/** Rounds ticks down to a multiple of `count` parts of a second. */
function roundTicks(moment: Argument, scale: number, unit: number, count: bigint): ColumnVector {
	const source = (moment.column.full() as ColumnVector).data as BigInt64Array;
	const factor = BigInt(ticksPerSecond[Math.max(unit - scale, 0)]!);
	const divisor = BigInt(ticksPerSecond[Math.max(scale - unit, 0)]!);
	const result = new BigInt64Array(source.length);
	for (let row = 0; row < source.length; row++) {
		const scaled = source[row]! * factor;
		if (factor !== 1n && BigInt.asIntN(64, scaled) !== scaled) throw new DbError("DECIMAL_OVERFLOW", "Numeric overflow");
		result[row] = scaled >= 0n ? (scaled / count / divisor) * count : ((scaled + 1n) / count / divisor - 1n) * count;
	}
	return new ColumnVector("i64", result);
}

/** Rounds dates or times down to a multiple of `count` units. The type of the result is that of `to_start_of_interval`. */
export function startOfInterval(moment: Argument, unit: IntervalUnit, count: bigint, resultType: DataType, zone: TimeZone): ColumnVector {
	const { type } = moment;
	if (dayUnits.has(unit)) return roundDays(moment, unit, count, zone);
	if (unit === "day") return timesColumn(roundToDays(moment, count, zone), resultType);
	if (moment.column.size === 0) return resultType.createColumn() as ColumnVector;
	const wrong = (what: string): never => {
		throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", `Illegal type ${what} of argument for function to_start_of_interval`);
	};
	if (isDay(type)) wrong("Date");
	const scale = unitScale[unit];
	if (scale === undefined) return timesColumn(roundTimes(moment, unit, count, zone), resultType);
	if (!isDateTime64(type)) return wrong("DateTime");
	return roundTicks(moment, type.scale, scale, count);
}

function wrongType(message: string): never {
	throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", message);
}

function checkMoment(name: string, type: DataType, what: string): void {
	if (type.id === "date" || type.id === "datetime" || type.id === "datetime64") return;
	wrongType(`Illegal type ${type.name} of ${what} of function ${name}. Should be a date or a date with time`);
}

function checkZoneType(name: string, arg: ArgumentInfo): void {
	if (arg.type.id === "string") return;
	wrongType(
		`Illegal type ${arg.type.name} of argument of function ${name}. This argument is optional and must be a constant string with timezone name`,
	);
}

function checkCount(name: string, args: readonly ArgumentInfo[]): void {
	if (args.length === 2 || args.length === 3) return;
	throw new DbError(
		"NUMBER_OF_ARGUMENTS_DOESNT_MATCH",
		`Number of arguments for function ${name} doesn't match: passed ${args.length}, should be 2 or 3`,
	);
}

const toStartOfInterval: FunctionDefinition = {
	name: "to_start_of_interval",
	constantArguments: [1, 2],
	returnType(args) {
		const name = "to_start_of_interval";
		checkCount(name, args);
		const [moment, interval, zone] = args as [ArgumentInfo, ArgumentInfo, ArgumentInfo?];
		checkMoment(name, moment.type, "argument");
		if (!isInterval(interval.type))
			return wrongType(`Illegal type ${interval.type.name} of argument of function ${name}. Should be an interval of time`);
		const { unit } = interval.type;
		if (zone) {
			checkZoneType(name, zone);
			if (isDay(moment.type) && dayUnits.has(unit)) {
				const kind = unit[0]!.toUpperCase() + unit.slice(1);
				wrongType(
					`The timezone argument of function ${name} with interval type ${kind} is allowed only when the 1st argument has the type datetime or datetime64`,
				);
			}
		}
		if (dayUnits.has(unit)) return types.date;
		const scale = unitScale[unit];
		return scale === undefined ? new DateTimeType(resultZone(args, 2)) : new DateTime64Type(scale, resultZone(args, 2));
	},
	execute(args, resultType) {
		const [moment, interval] = args as [Argument, Argument];
		const zone = zoneOf(args, 2);
		const count = constantValue(interval) as bigint;
		if (count <= 0n)
			throw new DbError("ARGUMENT_OUT_OF_BOUND", "Value for second argument of function to_start_of_interval must be positive");
		return startOfInterval(moment, (interval.type as { unit: IntervalUnit } & DataType).unit, count, resultType, zone);
	},
	monotonicity: alwaysIncreasing,
};

/** The unit that the first argument names. */
function namedUnit(arg: ArgumentInfo | Argument): IntervalUnit {
	const text = constantValue(arg);
	if (typeof text !== "string" || arg.type.id !== "string")
		return wrongType("First argument for function date_trunc must be constant string: name of datepart");
	if (text === "") throw new DbError("BAD_ARGUMENTS", "First argument (name of datepart) for function date_trunc cannot be empty");
	const unit = intervalUnits.find((name) => name === text);
	if (!unit) throw new DbError("BAD_ARGUMENTS", `${text} doesn't look like datepart name in date_trunc`);
	return unit;
}

const dateTrunc: FunctionDefinition = {
	name: "date_trunc",
	returnType(args) {
		const name = "date_trunc";
		checkCount(name, args);
		const [part, moment, zone] = args as [ArgumentInfo, ArgumentInfo, ArgumentInfo?];
		const unit = namedUnit(part);
		checkMoment(name, moment.type, "2nd argument");
		if (isDay(moment.type) && (unit === "hour" || unit === "minute" || unit === "second"))
			wrongType(`Illegal type Date of argument for function ${name}`);
		if (zone) {
			checkZoneType(name, zone);
			if (isDay(moment.type) && dayUnits.has(unit)) {
				wrongType(
					`The timezone argument of function ${name} with datepart '${unit}' is allowed only when the 2nd argument has the type DateTime`,
				);
			}
		}
		return dayUnits.has(unit) ? types.date : new DateTimeType(resultZone(args, 2, 1));
	},
	execute(args, resultType) {
		const [part, moment] = args as [Argument, Argument];
		const unit = namedUnit(part);
		// The result has no parts of a second, so that the second is all that is left.
		const whole = isDateTime64(moment.type) && unitScale[unit] !== undefined ? "second" : unit;
		return startOfInterval(moment, whole, 1n, resultType, zoneOf(args, 2, 1));
	},
	monotonicity: alwaysIncreasing,
};

register(toStartOfInterval, dateTrunc);
