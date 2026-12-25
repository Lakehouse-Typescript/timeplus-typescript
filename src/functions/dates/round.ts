import { type Column, ColumnVector } from "../../columns/index.ts";
import { ticksPerSecond } from "../../common/date-text.ts";
import {
	dayOfWeek,
	endOfMonth,
	epochIndex,
	startOfIsoYear,
	startOfMonth,
	startOfQuarter,
	startOfWeek,
	startOfYear,
} from "../../common/days.ts";
import { DbError } from "../../common/errors.ts";
import type { TimeZone } from "../../common/time-zone.ts";
import { type DataType, DateTime64Type, DateTimeType, isDateTime, isDateTime64, types } from "../../types/index.ts";
import { register } from "../core/define.ts";
import type { Argument, FunctionContext, FunctionDefinition } from "../function.ts";
import { alwaysIncreasing, checkMomentArguments, checkWeekArguments, dayStarts, needsTime, notBefore1970, weekMode } from "./extract.ts";
import {
	DayTable,
	dayIndexesOf,
	isDay,
	isUnsigned,
	newNumbers,
	resultZone,
	type Seconds,
	secondsOf,
	secondsOfTicks,
	ticksColumn,
	typeZone,
	zoneOf,
} from "./moments.ts";
import { fillByPeriods } from "./tick-periods.ts";

/** With this setting, functions of `date32` and `datetime64` give these types as well, and not `date` and `datetime`. */
const extended = (type: DataType, context: FunctionContext): boolean =>
	!isUnsigned(type) && context.settings.bool("enable_extended_results_for_datetime_functions");

function checkZoneName(name: string, zone: string, given: boolean): string {
	if (given && zone === "") {
		throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", `Function ${name} supports a 2nd argument (optional) that must be a valid time zone`);
	}
	return zone;
}

/** Tables with the day number of the start of a period: for days since 1970, for all days cut to 16 bits, and for all days. */
class PeriodTables {
	readonly #unsigned: DayTable;
	readonly #cut: DayTable;
	readonly #whole: DayTable;

	constructor(start: (index: number) => number, cut = start) {
		this.#unsigned = new DayTable((index) => Math.max(start(index) - epochIndex, 0));
		this.#cut = new DayTable((index) => cut(index) - epochIndex);
		this.#whole = new DayTable((index) => start(index) - epochIndex);
	}

	column(moment: Argument, zone: TimeZone, resultType: DataType): ColumnVector {
		const indexes = notBefore1970(moment.type, dayIndexesOf(moment, zone));
		if (resultType.id === "date32") return this.#whole.column("i32", indexes);
		return (isUnsigned(moment.type) ? this.#unsigned : this.#cut).column("u16", indexes);
	}
}

/** The first day of the ISO year for signed types that become `date`: days beyond the end of `date` count as its last day. */
const startOfIsoYearInDates = (index: number) => startOfIsoYear(Math.min(index, 0xffff + epochIndex));

const dayPeriods: readonly {
	name: string;
	aliases?: readonly string[];
	start: (index: number) => number;
}[] = [
	{ name: "to_monday", start: startOfWeek },
	{ name: "to_start_of_month", start: startOfMonth },
	{ name: "to_last_day_of_month", aliases: ["last_day"], start: endOfMonth },
	{ name: "to_start_of_quarter", start: startOfQuarter },
	{ name: "to_start_of_year", start: startOfYear },
];

const isoYear = new PeriodTables(startOfIsoYear, startOfIsoYearInDates);

/** A function whose result is a day of the calendar near the given one. */
function dayPeriod(name: string, tables: PeriodTables): FunctionDefinition {
	return {
		name,
		returnType(args, context) {
			checkMomentArguments(name, args, true);
			checkZoneName(name, resultZone(args, 1), args.length === 2);
			return extended(args[0]!.type, context) ? types.date32 : types.date;
		},
		execute: (args, resultType) => tables.column(args[0]!, zoneOf(args, 1), resultType),
		monotonicity: alwaysIncreasing,
	};
}

const startOfIsoYearFunction: FunctionDefinition = {
	...dayPeriod("to_start_of_iso_year", isoYear),
	execute(args, resultType) {
		const [moment] = args as [Argument];
		const column = isoYear.column(moment, zoneOf(args, 1), resultType);
		if (resultType.id === "date" && !isUnsigned(moment.type)) {
			const { data } = column;
			const values = (moment.column.full() as ColumnVector).data;
			for (let row = 0; row < data.length; row++) if (values[row]! < 0) data[row] = 0;
		}
		return column;
	},
};

/** Start of the week: Monday if the mode is odd, and else Sunday. */
export function startOfWeekByMode(index: number, mode: number): number {
	const weekday = dayOfWeek(index);
	if (mode & 1) return index - weekday + 1;
	return weekday === 7 ? index : index - weekday;
}

const weekTables = [0, 1].map((mode) => new PeriodTables((index) => startOfWeekByMode(index, mode)));

const startOfWeekFunction: FunctionDefinition = {
	name: "to_start_of_week",
	constantArguments: [1, 2],
	returnType(args, context) {
		checkWeekArguments("to_start_of_week", args, true);
		return extended(args[0]!.type, context) ? types.date32 : types.date;
	},
	execute: (args, resultType) => weekTables[weekMode(args) & 1]!.column(args[0]!, zoneOf(args, 2), resultType),
	monotonicity: alwaysIncreasing,
};

/** Rounds seconds down to a multiple of `step` seconds, counted from 1970, or from the start of the day unless `plain`. */
export function roundSeconds(times: Seconds, step: number, plain: boolean, zone: TimeZone, unsigned: boolean): Seconds {
	const result = unsigned ? new Uint32Array(times.length) : new Float64Array(times.length);
	if (plain) {
		// Times that follow each other are mostly in the same period.
		let start = 0;
		let end = 0;
		for (let row = 0; row < times.length; row++) {
			const time = times[row]!;
			if (time < start || time >= end) {
				start = Math.floor(time / step) * step;
				end = start + step;
			}
			result[row] = start;
		}
		return result;
	}
	for (let row = 0; row < times.length; row++) {
		const time = times[row]!;
		const passed = time - zone.dayStart(zone.dayAt(time));
		const rounded = time - (passed % step);
		result[row] = unsigned && rounded < 0 ? 0 : rounded;
	}
	return result;
}

interface TimePeriod {
	readonly name: string;
	readonly aliases?: readonly string[];
	round(times: Seconds, zone: TimeZone, unsigned: boolean, inResultType: boolean): Seconds;
	/** Seconds that {@link round} rounds down to a multiple of, if it does nothing else in this time zone. */
	step?(zone: TimeZone): number | undefined;
}

const steps = (seconds: number, isPlain: (zone: TimeZone) => boolean): Pick<Required<TimePeriod>, "round" | "step"> => ({
	round: (times, zone, unsigned) => roundSeconds(times, seconds, isPlain(zone), zone, unsigned),
	step: (zone) => (isPlain(zone) ? seconds : undefined),
});
const minutes = (count: number) => steps(count * 60, (zone) => zone.wholeMinutes);

const timePeriods: readonly TimePeriod[] = [
	{ name: "to_start_of_minute", ...minutes(1) },
	{ name: "to_start_of_five_minutes", aliases: ["to_start_of_five_minute"], ...minutes(5) },
	{ name: "to_start_of_ten_minutes", ...minutes(10) },
	{ name: "to_start_of_fifteen_minutes", ...minutes(15) },
	{ name: "to_start_of_hour", ...steps(3600, (zone) => zone.wholeHours) },
	{
		name: "time_slot",
		round: (times, zone, unsigned, wide) => {
			if (unsigned || wide) return roundSeconds(times, 1800, true, zone, unsigned);
			// Without the setting for wide results, times before 1970 are rounded up.
			return (times as Float64Array).map((time) => time - (time % 1800));
		},
	},
];

/** The type of a time that was rounded. */
function roundedType(name: string, args: Parameters<FunctionDefinition["returnType"]>[0], context: FunctionContext): DataType {
	checkMomentArguments(name, args);
	const { type } = args[0]!;
	const zone = checkZoneName(name, resultZone(args, 1), args.length === 2);
	if (extended(type, context)) return new DateTime64Type(isDateTime64(type) ? type.scale : 3, zone);
	return new DateTimeType(zone);
}

/** A column of `datetime` or `datetime64` values from seconds. */
export function timesColumn(seconds: Seconds, type: DataType): ColumnVector {
	if (isDateTime64(type)) return ticksColumn(seconds, type.scale);
	if (seconds instanceof Uint32Array) return new ColumnVector("u32", seconds);
	const result = newNumbers("u32", seconds.length);
	for (let row = 0; row < seconds.length; row++) result[row] = seconds[row]!;
	return new ColumnVector("u32", result);
}

/** The seconds of `datetime64` values, rounded down to a multiple of `step`. */
function roundTicks(column: Column, scale: number, step: number): Column | undefined {
	const result = new Uint32Array(column.size);
	const isDone = fillByPeriods(column, scale, true, result, (time, period) => {
		period.start = Math.floor(time / step) * step;
		period.end = period.start + step;
		period.value = period.start;
	});
	return isDone ? new ColumnVector("u32", result) : undefined;
}

function defineTimePeriod({ name, aliases, round, step }: TimePeriod): FunctionDefinition {
	return {
		name,
		...(aliases && { aliases }),
		returnType: (args, context) => roundedType(name, args, context),
		execute(args, resultType, rows) {
			const [moment] = args as [Argument];
			const { type } = moment;
			if (isDay(type)) {
				if (rows === 0) return resultType.createColumn();
				if (isDateTime64(resultType)) throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", `Illegal type Date32 of argument for function ${name}`);
				needsTime(name);
			}
			const zone = typeZone(resultType);
			const plainStep = step?.(zone);
			if (plainStep && isDateTime64(type) && !isDateTime64(resultType)) {
				const rounded = roundTicks(moment.column, type.scale, plainStep);
				if (rounded) return rounded;
			}
			const times = isDateTime64(type) ? secondsOfTicks(moment.column, type.scale, true) : secondsOf(moment);
			return timesColumn(round(times, zone, isDateTime(type), isDateTime64(resultType)), resultType);
		},
		monotonicity: alwaysIncreasing,
	};
}

const startOfDay: FunctionDefinition = {
	name: "to_start_of_day",
	returnType: (args, context) => roundedType("to_start_of_day", args, context),
	execute(args, resultType) {
		const [moment] = args as [Argument];
		const zone = typeZone(resultType);
		if (!isDateTime64(moment.type)) return timesColumn(dayStarts(moment, zone), resultType);
		const times = secondsOfTicks(moment.column, moment.type.scale, true);
		return timesColumn(
			times.map((time) => zone.dayStart(zone.dayAt(time))),
			resultType,
		);
	},
	monotonicity: alwaysIncreasing,
};

/** Rounding of the ticks of a `datetime64`. The scale of the result is at least that of the unit. */
const tickPeriods = [
	{ name: "to_start_of_second", scale: 0 },
	{ name: "to_start_of_millisecond", scale: 3 },
	{ name: "to_start_of_microsecond", scale: 6 },
	{ name: "to_start_of_nanosecond", scale: 9 },
];

function defineTickPeriod({ name, scale: unit }: (typeof tickPeriods)[number]): FunctionDefinition {
	return {
		name,
		returnType(args) {
			checkMomentArguments(name, args);
			const { type } = args[0]!;
			return new DateTime64Type(Math.max(isDateTime64(type) ? type.scale : 3, unit), resultZone(args, 1));
		},
		execute(args, resultType, rows) {
			const { type, column } = args[0]!;
			if (!isDateTime64(type)) {
				if (rows === 0) return resultType.createColumn();
				if (isDay(type)) needsTime(name);
				throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", `Illegal type datetime of argument for function ${name}`);
			}
			const source = (column.full() as ColumnVector).data as BigInt64Array;
			if (type.scale === unit) return new ColumnVector("i64", source);
			if (type.scale < unit) {
				const factor = BigInt(ticksPerSecond[unit - type.scale]!);
				return new ColumnVector(
					"i64",
					source.map((ticks) => ticks * factor),
				);
			}
			const step = BigInt(ticksPerSecond[type.scale - unit]!);
			// Ticks before 1970 lose a whole second as well, except for whole seconds as the unit.
			const below = BigInt(ticksPerSecond[type.scale]!);
			return new ColumnVector(
				"i64",
				source.map((ticks) => {
					const rest = ticks % step;
					return rest < 0n ? ticks - rest - below : ticks - rest;
				}),
			);
		},
		monotonicity: alwaysIncreasing,
	};
}

register(
	...dayPeriods.map(({ name, aliases, start }) => ({ ...dayPeriod(name, new PeriodTables(start)), ...(aliases && { aliases }) })),
	startOfIsoYearFunction,
	startOfWeekFunction,
	...timePeriods.map(defineTimePeriod),
	startOfDay,
	...tickPeriods.map(defineTickPeriod),
);
