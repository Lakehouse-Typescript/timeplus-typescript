import { type Column, ColumnVector, type VectorKind } from "../../columns/index.ts";
import { SplitTicks, ticksPerSecond } from "../../common/date-text.ts";
import { dayIndex, epochIndex, lastIndex, secondsPerDay } from "../../common/days.ts";
import { DbError } from "../../common/errors.ts";
import { TimeZone } from "../../common/time-zone.ts";
import {
	type DataType,
	DateTime64Type,
	DateTimeType,
	DateType,
	getServerTimeZone,
	isDateTime,
	isDateTime64,
	isInteger,
} from "../../types/index.ts";
import { type Argument, type ArgumentInfo, constantValue } from "../function.ts";
import { fillByPeriods } from "./tick-periods.ts";

/** Seconds of many rows. Those of a `datetime` column are its own data. */
export type Seconds = Uint32Array | Float64Array;

export type MomentType = DateType | DateTimeType | DateTime64Type;

export const isMoment = (type: DataType): type is MomentType =>
	type instanceof DateType || type instanceof DateTimeType || type instanceof DateTime64Type;
export const isDay = (type: DataType): type is DateType => type instanceof DateType;

/** As in Proton, `bool` counts as an integer. */
export const isWholeNumber = (type: DataType): boolean => isInteger(type) || type.id === "bool";

/** True for `date` and `datetime`. They have nothing before 1970, and functions give 1970 for them instead of something earlier. */
export const isUnsigned = (type: DataType): boolean => type.id === "date" || type.id === "datetime";

/** Name of the time zone given by an argument; throws if that is not a constant string. */
function zoneNameOf(arg: ArgumentInfo | Argument): string {
	const name = constantValue(arg);
	if (typeof name !== "string") {
		throw new DbError("ILLEGAL_COLUMN", `Illegal column ${arg.name} of time zone argument of function, must be a constant string`);
	}
	return name;
}

/**
 * Name of the time zone of a result: that of the argument at `zonePosition`, which is the last one, or else the one that the type of the
 * time has. Empty if there is neither.
 */
export function resultZone(args: readonly (ArgumentInfo | Argument)[], zonePosition: number, timePosition = 0): string {
	if (args.length === zonePosition + 1) return zoneNameOf(args[zonePosition]!);
	const type = args[timePosition]?.type;
	return type && (isDateTime(type) || isDateTime64(type)) && type.explicitTimeZone ? type.timeZone : "";
}

/** The time zone to compute with: that of the argument at `zonePosition`, or else that of the type of the time. */
export function zoneOf(args: readonly Argument[], zonePosition: number, timePosition = 0): TimeZone {
	if (args.length === zonePosition + 1) {
		const name = zoneNameOf(args[zonePosition]!);
		if (name === "") throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", "Provided time zone must be non-empty and be a valid time zone");
		return TimeZone.get(name);
	}
	return typeZone(args[timePosition]?.type);
}

/** The time zone of a type, which for types without one is that of the server. */
export function typeZone(type: DataType | undefined): TimeZone {
	return TimeZone.get(type && (isDateTime(type) || isDateTime64(type)) ? type.timeZone : getServerTimeZone());
}

const split = new SplitTicks();

/** Whole seconds of `datetime64` values, rounded down, or towards 1970 with `towardsZero`. */
export function secondsOfTicks(column: Column, scale: number, towardsZero = false): Float64Array {
	const { words } = column.full() as ColumnVector;
	const rows = words.length / 2;
	const result = new Float64Array(rows);
	const perSecond = ticksPerSecond[scale]!;
	for (let row = 0; row < rows; row++) {
		const high = words[2 * row + 1]!;
		const low = words[2 * row]! >>> 0;
		if (row > 0 && high === words[2 * row - 1] && low === words[2 * row - 2]! >>> 0) {
			result[row] = result[row - 1]!;
		} else if (high > -0x20_0000 && high < 0x20_0000) {
			const value = high * 0x1_0000_0000 + low;
			result[row] = towardsZero ? Math.trunc(value / perSecond) + 0 : Math.floor(value / perSecond);
		} else {
			split.set(low, high, scale);
			result[row] = towardsZero && split.seconds < 0 && split.ticks > 0 ? split.seconds + 1 : split.seconds;
		}
	}
	return result;
}

/** Whole seconds of a `datetime` or `datetime64` column. */
export function secondsOf(arg: Argument, towardsZero = false): Seconds {
	if (isDateTime64(arg.type)) return secondsOfTicks(arg.column, arg.type.scale, towardsZero);
	return (arg.column.full() as ColumnVector).data as Uint32Array;
}

/** A search for the stretch of a time is worth it only if the rows after it are in the same one. */
const tooManySearches = (searches: number, rows: number) => searches * 16 > rows + 64;

/** Index of the day of each row, see common/days.ts. */
export function dayIndexesOf(arg: Argument, zone: TimeZone): Int32Array {
	if (isDateTime64(arg.type)) return dayIndexesOfTicks(arg.column, arg.type.scale, zone);
	if (!isDay(arg.type)) return dayIndexesOfSeconds(secondsOf(arg), zone);
	const days = (arg.column.full() as ColumnVector).data as Uint16Array | Int32Array;
	const result = new Int32Array(days.length);
	if (arg.type.id === "date") for (let row = 0; row < days.length; row++) result[row] = days[row]! + epochIndex;
	else for (let row = 0; row < days.length; row++) result[row] = dayIndex(days[row]!);
	return result;
}

function dayIndexesOfTicks(column: Column, scale: number, zone: TimeZone): Int32Array {
	const result = new Int32Array(column.size);
	let searches = 0;
	const isDone = fillByPeriods(column, scale, false, result, (time, period, row) => {
		if (tooManySearches(++searches, row) || !zone.seek(time)) {
			period.start = 0;
			period.end = 0;
			period.value = zone.dayAt(time);
			return;
		}
		const day = Math.trunc((time + zone.offset + epochIndex * secondsPerDay) / secondsPerDay);
		const start = (day - epochIndex) * secondsPerDay - zone.offset;
		period.start = Math.max(zone.from, start);
		period.end = Math.min(zone.until, start + secondsPerDay);
		period.value = day;
	});
	return isDone ? result : dayIndexesOfSeconds(secondsOfTicks(column, scale), zone);
}

export function dayIndexesOfSeconds(times: Seconds, zone: TimeZone): Int32Array {
	const result = new Int32Array(times.length);
	let from = 0;
	let until = 0;
	let shift = 0;
	let searches = 0;
	for (let row = 0; row < times.length; row++) {
		const time = times[row]!;
		if (time < from || time >= until) {
			if (tooManySearches(++searches, row) || !zone.seek(time)) {
				result[row] = zone.dayAt(time);
				continue;
			}
			from = zone.from;
			until = zone.until;
			shift = zone.offset + epochIndex * secondsPerDay;
		}
		result[row] = ((time + shift) / secondsPerDay) | 0;
	}
	return result;
}

/**
 * What the clock shows, in seconds since 1900-01-01 00:00:00 on the clock. If a day is longer than 24 hours because the clock was set back at
 * its end, the last hour repeats. Times before 1900 give something negative, and those after 2299 have 23 hours.
 */
export function clocksOf(times: Seconds, zone: TimeZone): Float64Array {
	const result = new Float64Array(times.length);
	let from = 0;
	let until = 0;
	let shift = 0;
	let searches = 0;
	for (let row = 0; row < times.length; row++) {
		const time = times[row]!;
		if (time < from || time >= until) {
			if (tooManySearches(++searches, row) || !zone.seek(time)) {
				const index = zone.dayAt(time);
				result[row] = index * secondsPerDay + clockInDay(zone, index, time);
				continue;
			}
			from = zone.from;
			until = zone.until;
			shift = zone.offset + epochIndex * secondsPerDay;
		}
		result[row] = time + shift;
	}
	return result;
}

/** Seconds of the day that the clock shows at a time of the day `index`, less than 86400. */
export function clockInDay(zone: TimeZone, index: number, time: number): number {
	const clock = zone.clockOn(index, time);
	return clock < secondsPerDay ? clock : 23 * 3600 + (clock % 3600);
}

/** Puts `seconds * perSecond + ticks` into a row of a column of 64 bits, given by its words. */
export function putTicks(words: Int32Array, row: number, seconds: number, ticks: number, perSecond: number): void {
	const value = seconds * perSecond + ticks;
	const low =
		value >= Number.MIN_SAFE_INTEGER && value <= Number.MAX_SAFE_INTEGER ? value >>> 0 : (Math.imul(seconds, perSecond) + ticks) >>> 0;
	words[2 * row] = low;
	words[2 * row + 1] = Math.round((value - low) / 0x1_0000_0000);
}

/** A column of `datetime64` values from whole seconds. */
export function ticksColumn(seconds: ArrayLike<number>, scale: number): ColumnVector {
	const column = new ColumnVector("i64", new BigInt64Array(seconds.length));
	const { words } = column;
	const perSecond = ticksPerSecond[scale]!;
	for (let row = 0; row < seconds.length; row++) putTicks(words, row, seconds[row]!, 0, perSecond);
	return column;
}

type SmallKind = Exclude<VectorKind, "i64" | "u64" | "f32" | "f64">;

const arrays = { u8: Uint8Array, u16: Uint16Array, u32: Uint32Array, i8: Int8Array, i16: Int16Array, i32: Int32Array } as const;

/** A new column of numbers of up to 32 bits. Numbers that are too large are cut to the size of the type, as in Proton. */
export function newNumbers(kind: SmallKind, rows: number): InstanceType<(typeof arrays)[SmallKind]> {
	return new arrays[kind](rows);
}

/** Below this number of rows a function of the day is computed for each row, and above for all days there are. */
const enoughRowsForTable = 20_000;

/** A function of the day, which can keep its results for all days. */
export class DayTable {
	readonly #compute: (index: number) => number;
	#values: Int32Array | undefined;

	constructor(compute: (index: number) => number) {
		this.#compute = compute;
	}

	/** Numbers for the days with these indexes. */
	column(kind: SmallKind, indexes: Int32Array): ColumnVector {
		const result = newNumbers(kind, indexes.length);
		if (!this.#values && indexes.length >= enoughRowsForTable) {
			this.#values = new Int32Array(lastIndex + 1);
			for (let index = 0; index <= lastIndex; index++) this.#values[index] = this.#compute(index);
		}
		const values = this.#values;
		if (values) for (let row = 0; row < indexes.length; row++) result[row] = values[indexes[row]!]!;
		else for (let row = 0; row < indexes.length; row++) result[row] = this.#compute(indexes[row]!);
		return new ColumnVector(kind, result);
	}
}
