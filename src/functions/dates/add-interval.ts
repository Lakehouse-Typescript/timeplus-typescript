import { type Column, ColumnVector } from "../../columns/index.ts";
import { ticksPerSecond } from "../../common/date-text.ts";
import {
	addMonths,
	addYears,
	dayIndex,
	dayOfMonthOf,
	daysInMonth,
	epochIndex,
	indexOfDate,
	monthOf,
	shiftIndex,
	yearOf,
} from "../../common/days.ts";
import { DbError } from "../../common/errors.ts";
import type { TimeZone } from "../../common/time-zone.ts";
import { type DataType, DateTime64Type, DateTimeType, type IntervalUnit, isDateTime, isDateTime64 } from "../../types/index.ts";
import { register } from "../core/define.ts";
import type { Argument, FunctionDefinition } from "../function.ts";
import { type Deltas, readDeltas } from "./deltas.ts";
import { dayStarts } from "./extract.ts";
import { isDay, isMoment, putTicks, resultZone, secondsOfTicks, zoneOf } from "./moments.ts";

/** Units with the same length everywhere, in seconds. */
const unitSeconds: Partial<Record<IntervalUnit, number>> = { second: 1, minute: 60, hour: 3600 };
/** Digits after the point of a second that parts of a second have. */
export const unitScale: Partial<Record<IntervalUnit, number>> = { millisecond: 3, microsecond: 6, nanosecond: 9 };
/** The other units, in days or months. */
const unitDays: Partial<Record<IntervalUnit, number>> = { day: 1, week: 7 };
const unitMonths: Partial<Record<IntervalUnit, number>> = { month: 1, quarter: 3 };

const isSafe = (value: number) => value >= Number.MIN_SAFE_INTEGER && value <= Number.MAX_SAFE_INTEGER;

/** Adds a number of months that does not fit into 53 bits. Years have 16 bits in Proton. */
function addManyMonths(index: number, delta: bigint): number {
	const months = BigInt(monthOf[index]!) - 1n + delta;
	const past = ((months % 12n) + 12n) % 12n;
	const year = Number(BigInt.asIntN(16, BigInt(yearOf[index]!) + (months - past) / 12n));
	return indexOfDate(year, Number(past) + 1, Math.min(dayOfMonthOf[index]!, daysInMonth(year, Number(past) + 1)));
}

/** The day some time after the day `index`, for units of days and longer ones. */
type DayShift = (index: number, row: number) => number;

function dayShift(unit: IntervalUnit, deltas: Deltas): DayShift {
	const days = unitDays[unit];
	if (days !== undefined) return (index, row) => shiftIndex(index, Math.imul(deltas.low(row), days));
	const months = unitMonths[unit];
	if (months !== undefined) {
		return (index, row) => {
			const delta = deltas.number(row) * months;
			return isSafe(delta) ? addMonths(index, delta) : addManyMonths(index, BigInt.asIntN(64, deltas.big(row) * BigInt(months)));
		};
	}
	return (index, row) => addYears(index, deltas.low(row));
}

function addToDays(moment: Argument, deltas: Deltas, unit: IntervalUnit): ColumnVector {
	const source = (moment.column.full() as ColumnVector).data as Uint16Array | Int32Array;
	const unsigned = source instanceof Uint16Array;
	const result = unsigned ? new Uint16Array(source.length) : new Int32Array(source.length);
	const days = unitDays[unit];
	if (days !== undefined) {
		for (let row = 0; row < source.length; row++) result[row] = source[row]! + Math.imul(deltas.low(row), days);
	} else {
		const shift = dayShift(unit, deltas);
		for (let row = 0; row < source.length; row++) {
			const day = shift(dayIndex(source[row]!), row) - epochIndex;
			result[row] = unsigned && day < 0 ? 0 : day;
		}
	}
	return new ColumnVector(unsigned ? "u16" : "i32", result);
}

/** Moves a time by days, months or years: the clock shows the same time on the other day. */
function moveDay(time: number, row: number, shift: DayShift, zone: TimeZone): number {
	const index = zone.dayAt(time);
	return zone.timeOn(shift(index, row), zone.clockOn(index, time));
}

function addToTimes(times: Uint32Array, deltas: Deltas, unit: IntervalUnit, zone: TimeZone): ColumnVector {
	const result = new Uint32Array(times.length);
	const seconds = unitSeconds[unit];
	const scale = unitScale[unit];
	if (seconds !== undefined) {
		for (let row = 0; row < times.length; row++) result[row] = times[row]! + Math.imul(deltas.low(row), seconds);
	} else if (scale !== undefined) {
		// As in Proton, the ticks go into the 32 bits of the seconds.
		for (let row = 0; row < times.length; row++) result[row] = Math.imul(times[row]!, ticksPerSecond[scale]!) + deltas.low(row);
	} else {
		const shift = dayShift(unit, deltas);
		const saturates = unitDays[unit] === undefined;
		for (let row = 0; row < times.length; row++) {
			const time = moveDay(times[row]!, row, shift, zone);
			result[row] = saturates && time < 0 ? 0 : time;
		}
	}
	return new ColumnVector("u32", result);
}

/** Adds `deltas * factor` to `values * scale`, all in 64 bits. */
function addTicks(source: ColumnVector, scale: number, deltas: Deltas, factor: number): ColumnVector {
	const from = source.words;
	const rows = source.size;
	const column = new ColumnVector("i64", new BigInt64Array(rows));
	const { words } = column;
	const data = column.data as BigInt64Array;
	for (let row = 0; row < rows; row++) {
		const value = (from[2 * row + 1]! * 0x1_0000_0000 + (from[2 * row]! >>> 0)) * scale;
		const delta = deltas.number(row) * factor;
		const sum = value + delta;
		if (isSafe(value) && isSafe(delta) && isSafe(sum)) {
			words[2 * row] = sum;
			words[2 * row + 1] = Math.floor(sum / 0x1_0000_0000);
		} else {
			data[row] = (source.data[row] as bigint) * BigInt(scale) + deltas.big(row) * BigInt(factor);
		}
	}
	return column;
}

function addToTicks(column: Column, scale: number, deltas: Deltas, unit: IntervalUnit, zone: TimeZone): ColumnVector {
	const source = column.full() as ColumnVector;
	const perSecond = ticksPerSecond[scale]!;
	const seconds = unitSeconds[unit];
	if (seconds !== undefined) return addTicks(source, 1, deltas, seconds * perSecond);
	const digits = unitScale[unit];
	if (digits !== undefined) {
		return scale <= digits
			? addTicks(source, ticksPerSecond[digits - scale]!, deltas, 1)
			: addTicks(source, 1, deltas, ticksPerSecond[scale - digits]!);
	}
	const times = secondsOfTicks(source, scale, true);
	const from = source.words;
	const shift = dayShift(unit, deltas);
	const result = new ColumnVector("i64", new BigInt64Array(times.length));
	const { words } = result;
	for (let row = 0; row < times.length; row++) {
		const time = times[row]!;
		// What is left of the ticks fits into 32 bits.
		const ticks = (from[2 * row]! - Math.imul(time, perSecond)) | 0;
		putTicks(words, row, moveDay(time, row, shift, zone), ticks, perSecond);
	}
	return result;
}

/** The type that a date or time has after adding a number of units; `zone` is the name of the time zone or empty. */
export function shiftedType(type: DataType, unit: IntervalUnit, zone: string, subtract: boolean): DataType {
	const scale = unitScale[unit];
	if (isDay(type)) {
		if (unitDays[unit] || unitMonths[unit] || unit === "year") return type;
		if (scale === undefined && type.id === "date") return new DateTimeType(zone);
		return new DateTime64Type(subtract ? 3 : (scale ?? 3), zone);
	}
	if (isDateTime64(type)) return new DateTime64Type(subtract ? type.scale : Math.max(type.scale, scale ?? 0), zone);
	return new DateTimeType(zone);
}

/** Adds `deltas` units to each date or time. The type of the result is that of {@link shiftedType}. */
export function addInterval(moment: Argument, deltas: Deltas, unit: IntervalUnit, zone: TimeZone): Column {
	const { type } = moment;
	if (isDateTime64(type)) return addToTicks(moment.column, type.scale, deltas, unit, zone);
	if (isDateTime(type)) return addToTimes((moment.column.full() as ColumnVector).data as Uint32Array, deltas, unit, zone);
	if (unitScale[unit] !== undefined) {
		if (moment.column.size === 0) return new ColumnVector("i64", new BigInt64Array(0));
		const name = type.id === "date" ? "Date" : "Date32";
		throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", `add_nanoseconds() cannot be used with ${name}`);
	}
	const seconds = unitSeconds[unit];
	if (seconds === undefined) return addToDays(moment, deltas, unit);
	const starts = dayStarts(moment, zone);
	if (type.id === "date") return addToTimes(Uint32Array.from(starts), deltas, unit, zone);
	return addTicks(ColumnVector.of("i64", Array.from(starts, BigInt)), 1000, deltas, seconds * 1000);
}

const nativeNumbers = new Set("bool uint8 uint16 uint32 uint64 int8 int16 int32 int64 float32 float64".split(" "));

function defineShift(unit: IntervalUnit, subtract: boolean): FunctionDefinition {
	const name = `${subtract ? "subtract" : "add"}_${unit}s`;
	return {
		name,
		constantArguments: [2],
		returnType(args) {
			if (args.length !== 2 && args.length !== 3) {
				throw new DbError(
					"NUMBER_OF_ARGUMENTS_DOESNT_MATCH",
					`Number of arguments for function ${name} doesn't match: passed ${args.length}, should be 2 or 3`,
				);
			}
			const { type } = args[0]!;
			if (!nativeNumbers.has(args[1]!.type.id))
				throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", `Second argument for function ${name} (delta) must be a number`);
			if (args.length === 2 && !isMoment(type)) {
				throw new DbError(
					"ILLEGAL_TYPE_OF_ARGUMENT",
					`Illegal type ${type.name} of first argument of function ${name}. Should be a date or a date with time`,
				);
			}
			if (args.length === 3 && !(isDateTime(type) && args[2]!.type.id === "string")) {
				throw new DbError(
					"ILLEGAL_TYPE_OF_ARGUMENT",
					`Function ${name} supports 2 or 3 arguments. The 1st argument must be of type date or datetime. The 2nd argument must be a number. The 3rd argument (optional) must be a constant string with timezone name. The timezone argument is allowed only when the 1st argument has the type datetime`,
				);
			}
			return shiftedType(type, unit, resultZone(args, 2), subtract);
		},
		execute(args) {
			const [moment, delta] = args as [Argument, Argument];
			const deltas = readDeltas(delta, delta.column.isConst && !moment.column.isConst);
			return addInterval(moment, subtract ? deltas.negated() : deltas, unit, zoneOf(args, 2));
		},
	};
}

const units: readonly IntervalUnit[] = [
	"nanosecond",
	"microsecond",
	"millisecond",
	"second",
	"minute",
	"hour",
	"day",
	"week",
	"month",
	"quarter",
	"year",
];

register(...units.flatMap((unit) => [defineShift(unit, false), defineShift(unit, true)]));
