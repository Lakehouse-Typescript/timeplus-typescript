import { ColumnVector, type Value } from "../../columns/index.ts";
import {
	dayIndex,
	dayOfMonthOf,
	dayOfWeek,
	dayOfWeekWithMode,
	dayOfYear,
	epochIndex,
	isoWeek,
	isoYear,
	monthOf,
	quarterOf,
	secondsPerDay,
	shiftIndex,
	startOfMonth,
	startOfWeek,
	startOfYear,
	weekOfMode,
	yearOf,
	yearWeek,
} from "../../common/days.ts";
import { DbError } from "../../common/errors.ts";
import { TimeZone } from "../../common/time-zone.ts";
import { type DataType, DateTimeType, isDateTime64, types } from "../../types/index.ts";
import { register } from "../core/define.ts";
import { type Argument, type ArgumentInfo, constantValue, type FunctionDefinition } from "../function.ts";
import {
	clocksOf,
	DayTable,
	dayIndexesOf,
	isDay,
	isMoment,
	isUnsigned,
	newNumbers,
	resultZone,
	type Seconds,
	secondsOf,
	secondsOfTicks,
	typeZone,
	zoneOf,
} from "./moments.ts";

/** Checks the arguments of a function of a date or time and an optional time zone. */
export function checkMomentArguments(name: string, args: readonly ArgumentInfo[], givesDay = false): void {
	if (args.length !== 1 && args.length !== 2) {
		throw new DbError(
			"NUMBER_OF_ARGUMENTS_DOESNT_MATCH",
			`Number of arguments for function ${name} doesn't match: passed ${args.length}, should be 1 or 2`,
		);
	}
	const { type } = args[0]!;
	if (!isMoment(type)) {
		throw new DbError(
			"ILLEGAL_TYPE_OF_ARGUMENT",
			`Illegal type ${type.name} of argument of function ${name}. Should be Date, Date32, DateTime or DateTime64`,
		);
	}
	if (args.length === 1) return;
	if (args[1]!.type.id !== "string") {
		throw new DbError(
			"ILLEGAL_TYPE_OF_ARGUMENT",
			`Function ${name} supports 1 or 2 arguments. The optional 2nd argument must be a constant string with a timezone name`,
		);
	}
	if (givesDay && isDay(type)) {
		throw new DbError(
			"ILLEGAL_TYPE_OF_ARGUMENT",
			`The timezone argument of function ${name} is allowed only when the 1st argument has the type DateTime or DateTime64`,
		);
	}
}

/** Throws the error for a date where a time is needed. */
export function needsTime(name: string): never {
	throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", `Illegal type DateTime of argument for function ${name}`);
}

/** Finds the day of a value of a type. */
function dayOfValue(type: DataType, value: Value, zone: TimeZone): number {
	if (isDay(type)) return dayIndex(Number(value));
	return zone.dayAt(secondOfValue(type, value));
}

function secondOfValue(type: DataType, value: Value): number {
	return isDateTime64(type) ? Math.floor(Number(value) / 10 ** type.scale) : Number(value);
}

type Monotonicity = NonNullable<FunctionDefinition["monotonicity"]>;

export const alwaysIncreasing: Monotonicity = () => ({ increasing: true, always: true });

function argumentZone(type: DataType, args: readonly ArgumentInfo[]): TimeZone {
	const name = args[args.length - 1];
	const given = args.length > 1 && name?.type.id === "string" ? constantValue(name) : undefined;
	return typeof given === "string" && TimeZone.exists(given) ? TimeZone.get(given) : typeZone(type);
}

/** For functions that only grow as long as `same` gives the same for both ends, such as the month while the year is the same. */
function increasingWithin(same: (index: number, clock: () => number) => number): Monotonicity {
	return (type, left, right, args) => {
		if (left === null || right === null) return undefined;
		const zone = argumentZone(type, args);
		const place = (value: Value) => {
			const index = dayOfValue(type, value, zone);
			return same(index, () => (isDay(type) ? 0 : zone.clockOn(index, secondOfValue(type, value))));
		};
		return place(left) === place(right) ? { increasing: true } : undefined;
	};
}

const unsignedTypes = { u8: types.uint8, u16: types.uint16, u32: types.uint32 };

interface DayFunction {
	readonly name: string;
	readonly aliases?: readonly string[];
	readonly kind: keyof typeof unsignedTypes;
	readonly compute: (index: number) => number;
	/** Times before 1970-01-01 00:00:00 on the clock count as that day if they are of type `datetime`. */
	readonly since1970?: boolean;
	/** The part of the calendar in which the function grows; without it, it grows everywhere. */
	readonly within?: (index: number) => number;
}

const dayNumber = (index: number) => index - epochIndex;

const dayFunctions: readonly DayFunction[] = [
	{ name: "to_year", aliases: ["year"], kind: "u16", compute: (index) => yearOf[index]! },
	{ name: "to_quarter", aliases: ["quarter"], kind: "u8", compute: quarterOf, within: startOfYear },
	{ name: "to_month", aliases: ["month"], kind: "u8", compute: (index) => monthOf[index]!, within: startOfYear },
	{
		name: "to_day_of_month",
		aliases: ["day", "day_of_month"],
		kind: "u8",
		compute: (index) => dayOfMonthOf[index]!,
		within: startOfMonth,
	},
	{ name: "to_day_of_year", aliases: ["day_of_year"], kind: "u16", compute: dayOfYear, within: startOfYear },
	{ name: "to_iso_year", kind: "u16", compute: isoYear, since1970: true },
	{ name: "to_iso_week", kind: "u8", compute: isoWeek, since1970: true, within: isoYear },
	{ name: "to_YYYYMM", kind: "u32", compute: (index) => yearOf[index]! * 100 + monthOf[index]! },
	{
		name: "to_YYYYMMDD",
		kind: "u32",
		compute: (index) => yearOf[index]! * 10000 + monthOf[index]! * 100 + dayOfMonthOf[index]!,
	},
	{ name: "to_relative_year_num", kind: "u16", compute: (index) => yearOf[index]! },
	{ name: "to_relative_quarter_num", kind: "u32", compute: (index) => yearOf[index]! * 4 + quarterOf(index) - 1 },
	{ name: "to_relative_month_num", kind: "u32", compute: (index) => yearOf[index]! * 12 + monthOf[index]! },
	// Weeks and days are cut to 16 bits.
	{ name: "to_relative_week_num", kind: "u32", compute: (index) => relativeWeek(index) & 0xffff },
	{ name: "to_relative_day_num", kind: "u32", compute: (index) => dayNumber(index) & 0xffff },
];

/** Number of the week since 1970; weeks start on Monday. */
export function relativeWeek(index: number): number {
	return Math.trunc(dayNumber(shiftIndex(index, 8 - dayOfWeek(index))) / 7);
}

/** Moves the days of `datetime` values that are before 1970 on the clock to 1970-01-01. */
export function notBefore1970(type: DataType, indexes: Int32Array): Int32Array {
	if (type.id === "datetime") for (let row = 0; row < indexes.length; row++) if (indexes[row]! < epochIndex) indexes[row] = epochIndex;
	return indexes;
}

function defineDayFunction({ name, aliases, kind, compute, since1970, within }: DayFunction): FunctionDefinition {
	const type = unsignedTypes[kind];
	const table = new DayTable(compute);
	return {
		name,
		...(aliases && { aliases }),
		constantArguments: [1],
		returnType(args) {
			checkMomentArguments(name, args);
			return type;
		},
		execute(args) {
			const [moment] = args as [Argument];
			const indexes = dayIndexesOf(moment, zoneOf(args, 1));
			return table.column(kind, since1970 ? notBefore1970(moment.type, indexes) : indexes);
		},
		dynamicResult: type,
		monotonicity: within ? increasingWithin(within) : alwaysIncreasing,
	};
}

/** The week and the day of the week, which take a mode before the time zone. */
interface WeekFunction {
	readonly name: string;
	readonly aliases: readonly string[];
	readonly kind: keyof typeof unsignedTypes;
	readonly compute: (index: number, mode: number) => number;
	readonly since1970?: boolean;
	readonly monotonicity: Monotonicity;
}

const weekFunctions: readonly WeekFunction[] = [
	{
		name: "to_week",
		aliases: ["week"],
		kind: "u8",
		compute: weekOfMode,
		since1970: true,
		monotonicity: increasingWithin(startOfYear),
	},
	{
		name: "to_year_week",
		aliases: ["yearweek"],
		kind: "u32",
		compute: (index, mode) => yearWeek(index, mode | 2),
		since1970: true,
		monotonicity: alwaysIncreasing,
	},
	{
		name: "to_day_of_week",
		aliases: ["day_of_week"],
		kind: "u8",
		compute: dayOfWeekWithMode,
		monotonicity: increasingWithin(startOfWeek),
	},
];

/** Checks the arguments of a function of a date or time, an optional mode and an optional time zone. */
export function checkWeekArguments(name: string, args: readonly ArgumentInfo[], givesDay = false): void {
	const wrong = (message: string): never => {
		throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", message);
	};
	const count = args.length;
	if (count < 1 || count > 3) {
		throw new DbError(
			"NUMBER_OF_ARGUMENTS_DOESNT_MATCH",
			`Number of arguments for function ${name} doesn't match: passed ${count}, expected 1, 2 or 3`,
		);
	}
	const type = args[0]!.type;
	const place = count === 2 ? "1st argument" : "argument";
	if (!isMoment(type)) wrong(`Illegal type ${type.name} of ${place} of function ${name}. Must be Date, Date32, DateTime or DateTime64`);
	if (count > 1 && args[1]!.type.id !== "uint8" && args[1]!.type.id !== "bool")
		wrong(`Illegal type ${args[1]!.type.name} of 2nd (optional) argument of function ${name}. Must be constant UInt8 (week mode)`);
	if (count < 3) return;
	if (args[2]!.type.id !== "string")
		wrong(`Illegal type ${args[2]!.type.name} of 3rd (optional) argument of function ${name}. Must be constant string (timezone name)`);
	if (givesDay && isDay(type))
		wrong(`The timezone argument of function ${name} is allowed only when the 1st argument is DateTime or DateTime64`);
}

/** The mode of a week function. */
export const weekMode = (args: readonly Argument[]): number => Number(constantValue(args[1]) ?? 0);

/** Tables of a function for each of its modes. */
export function tablesByMode(compute: (index: number, mode: number) => number): (mode: number) => DayTable {
	const tables = new Map<number, DayTable>();
	return (mode) => {
		let table = tables.get(mode);
		if (!table) tables.set(mode, (table = new DayTable((index) => compute(index, mode))));
		return table;
	};
}

function defineWeekFunction({ name, aliases, kind, compute, since1970, monotonicity }: WeekFunction): FunctionDefinition {
	const type = unsignedTypes[kind];
	const tables = tablesByMode(compute);
	return {
		name,
		aliases,
		constantArguments: [1, 2],
		returnType(args) {
			checkWeekArguments(name, args);
			return type;
		},
		execute(args) {
			const [moment] = args as [Argument];
			const mode = weekMode(args);
			const indexes = dayIndexesOf(moment, zoneOf(args, 2));
			return tables(mode).column(kind, since1970 ? notBefore1970(moment.type, indexes) : indexes);
		},
		dynamicResult: type,
		monotonicity,
	};
}

/** Functions of the time of the day. Each gets seconds since 1970 and gives a number for each. */
interface ClockFunction {
	readonly name: string;
	readonly aliases?: readonly string[];
	readonly kind: "u8" | "i32";
	readonly fill: (times: Seconds, zone: TimeZone) => Uint8Array | Int32Array;
	readonly monotonicity: Monotonicity;
}

export function hoursOf(times: Seconds, zone: TimeZone): Uint8Array {
	const clocks = clocksOf(times, zone);
	const result = new Uint8Array(clocks.length);
	for (let row = 0; row < clocks.length; row++) {
		const clock = clocks[row]!;
		if (clock < 0) result[row] = clock <= -3600 ? 23 : 0;
		else result[row] = (clock - Math.floor(clock / secondsPerDay) * secondsPerDay) / 3600;
	}
	return result;
}

export function minutesOf(times: Seconds, zone: TimeZone): Uint8Array {
	const result = new Uint8Array(times.length);
	if (zone.wholeHours && times instanceof Uint32Array) {
		for (let row = 0; row < times.length; row++) result[row] = ((times[row]! % 3600) / 60) | 0;
	} else {
		const clocks = clocksOf(times, zone);
		for (let row = 0; row < clocks.length; row++) {
			const time = times[row]!;
			if (zone.wholeHours && time >= 0) result[row] = ((time % 3600) / 60) | 0;
			else {
				const clock = clocks[row]!;
				result[row] = ((clock < 0 ? clock >>> 0 : clock) % 3600) / 60;
			}
		}
	}
	return result;
}

export function secondsOfMinute(times: Seconds, zone: TimeZone): Uint8Array {
	const result = new Uint8Array(times.length);
	if (zone.wholeMinutes) {
		for (let row = 0; row < times.length; row++) {
			const second = times[row]! % 60;
			result[row] = second < 0 ? second + 60 : second;
		}
	} else {
		const clocks = clocksOf(times, zone);
		for (let row = 0; row < clocks.length; row++) result[row] = clocks[row]! % 60;
	}
	return result;
}

export function offsetsOf(times: Seconds, zone: TimeZone): Int32Array {
	const result = new Int32Array(times.length);
	for (let row = 0; row < times.length; row++) result[row] = zone.offsetAt(times[row]!);
	return result;
}

const hourOf = (clock: number) => Math.floor(clock / 3600);

const clockFunctions: readonly ClockFunction[] = [
	{ name: "to_hour", aliases: ["hour"], kind: "u8", fill: hoursOf, monotonicity: increasingWithin((index) => index) },
	{
		name: "to_minute",
		aliases: ["minute"],
		kind: "u8",
		fill: minutesOf,
		monotonicity: increasingWithin((index, clock) => index * 100 + hourOf(clock())),
	},
	{
		name: "to_second",
		aliases: ["second"],
		kind: "u8",
		fill: secondsOfMinute,
		monotonicity: increasingWithin((index, clock) => index * 10000 + Math.floor(clock() / 60)),
	},
	{ name: "timezone_offset", kind: "i32", fill: offsetsOf, monotonicity: increasingWithin((index, clock) => index * 100000 + clock()) },
];

function defineClockFunction({ name, aliases, kind, fill, monotonicity }: ClockFunction): FunctionDefinition {
	const type = kind === "u8" ? types.uint8 : types.int32;
	return {
		name,
		...(aliases && { aliases }),
		constantArguments: [1],
		returnType(args) {
			checkMomentArguments(name, args);
			return type;
		},
		execute(args, _type, rows) {
			const [moment] = args as [Argument];
			const zone = zoneOf(args, 1);
			if (isDay(moment.type)) return rows === 0 ? type.createColumn() : needsTime(name);
			return new ColumnVector(kind, fill(secondsOf(moment), zone));
		},
		dynamicResult: type,
		monotonicity,
	};
}

/** Start of the day of each row of dates or times, in seconds since 1970. */
export function dayStarts(moment: Argument, zone: TimeZone, unsigned = isUnsigned(moment.type)): Float64Array {
	const indexes = dayIndexesOf(moment, zone);
	const result = new Float64Array(indexes.length);
	let last = -1;
	let start = 0;
	for (let row = 0; row < indexes.length; row++) {
		const index = indexes[row]!;
		if (index !== last) {
			last = index;
			start = unsigned ? zone.dayStartSince1970(index) : zone.dayStart(index);
		}
		result[row] = start;
	}
	return result;
}

/** Seconds since 1970: those of a time, or of the start of a day. */
export function secondsOfMoment(moment: Argument, zone: TimeZone): Seconds {
	return isDay(moment.type) ? dayStarts(moment, zone) : secondsOf(moment);
}

/** What `to_relative_hour_num` adds, so that division always gets a positive number. */
const hourBias = (1970 - 1900) * 366 * 86400;

/** Number of the hour since 1970, with hours starting where they do in the time zone. */
export function relativeHour(time: number, zone: TimeZone): number {
	return Math.trunc((time + hourBias + secondsPerDay - zone.epochOffset) / 3600) - hourBias / 3600;
}

const relativeFunctions: readonly { name: string; compute: (time: number, zone: TimeZone) => number }[] = [
	{
		name: "to_relative_hour_num",
		compute: (time, zone) => (time >= 0 && zone.wholeHours ? Math.floor(time / 3600) : relativeHour(time, zone)),
	},
	{ name: "to_relative_minute_num", compute: (time) => Math.floor(time / 60) },
	{ name: "to_relative_second_num", compute: (time) => time },
];

function defineRelativeFunction({ name, compute }: (typeof relativeFunctions)[number]): FunctionDefinition {
	return {
		name,
		constantArguments: [1],
		returnType(args) {
			checkMomentArguments(name, args);
			return types.uint32;
		},
		execute(args) {
			const [moment] = args as [Argument];
			const zone = zoneOf(args, 1);
			const times = isDay(moment.type)
				? dayStarts(moment, zone, name === "to_relative_second_num" && moment.type.id === "date")
				: secondsOf(moment);
			const result = newNumbers("u32", times.length);
			for (let row = 0; row < times.length; row++) result[row] = compute(times[row]!, zone);
			return new ColumnVector("u32", result);
		},
		dynamicResult: types.uint32,
		monotonicity: alwaysIncreasing,
	};
}

/** Digits of date and time as a number. */
const allDigits: FunctionDefinition = {
	name: "to_YYYYMMDDhhmmss",
	constantArguments: [1],
	returnType(args) {
		checkMomentArguments("to_YYYYMMDDhhmmss", args);
		return types.uint64;
	},
	execute(args) {
		const [moment] = args as [Argument];
		const zone = zoneOf(args, 1);
		const clocks = clocksOf(secondsOfMoment(moment, zone), zone);
		const column = new ColumnVector("u64", new BigUint64Array(clocks.length));
		const { words } = column;
		for (let row = 0; row < clocks.length; row++) {
			const clock = Math.max(clocks[row]!, 0);
			const index = Math.floor(clock / secondsPerDay);
			const second = clock - index * secondsPerDay;
			const day = yearOf[index]! * 10000 + monthOf[index]! * 100 + dayOfMonthOf[index]!;
			const time = Math.floor(second / 3600) * 10000 + Math.floor((second % 3600) / 60) * 100 + (second % 60);
			const value = day * 1e6 + time;
			words[2 * row] = value >>> 0;
			words[2 * row + 1] = Math.floor(value / 0x1_0000_0000);
		}
		return column;
	},
	dynamicResult: types.uint64,
	monotonicity: alwaysIncreasing,
};

/** The time of the day, put on 1970-01-02. */
const timeOfDay: FunctionDefinition = {
	name: "__to_time",
	returnType(args) {
		checkMomentArguments("__to_time", args);
		const zone = resultZone(args, 1);
		if (args.length === 2 && zone === "") {
			throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", "Function __to_time supports a 2nd argument (optional) that must be a valid time zone");
		}
		return new DateTimeType(zone);
	},
	execute(args, resultType, rows) {
		const [moment] = args as [Argument];
		const zone = typeZone(resultType);
		if (isDay(moment.type)) return rows === 0 ? resultType.createColumn() : needsTime("__to_time");
		const times = isDateTime64(moment.type) ? secondsOfTicks(moment.column, moment.type.scale, true) : secondsOf(moment);
		const result = newNumbers("u32", times.length);
		for (let row = 0; row < times.length; row++) {
			const time = times[row]!;
			result[row] = zone.clockOn(zone.dayAt(time), time) - zone.epochOffset + secondsPerDay;
		}
		return new ColumnVector("u32", result);
	},
	monotonicity: increasingWithin((index) => index),
};

register(
	...dayFunctions.map(defineDayFunction),
	...weekFunctions.map(defineWeekFunction),
	...clockFunctions.map(defineClockFunction),
	...relativeFunctions.map(defineRelativeFunction),
	allDigits,
	timeOfDay,
);
