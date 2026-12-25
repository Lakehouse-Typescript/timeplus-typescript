import { type Column, ColumnVector, type VectorKind, type WideKind } from "../../columns/index.ts";
import { dayCount, dayIndex, epochIndex, minDay } from "../../common/days.ts";
import { DbError } from "../../common/errors.ts";
import type { TimeZone } from "../../common/time-zone.ts";
import { type DataType, type DateTime64Type, type DateType, isDateTime64, isEnum, types } from "../../types/index.ts";
import { dayIndexesOfSeconds, isDay, secondsOfTicks, ticksColumn } from "../dates/moments.ts";
import { convertNumbers, isScaled, toScaled } from "./convert-numbers.ts";

/** Conversions into dates and times. The columns are plain: neither constant nor nullable. */

/** Numbers below this are days, and others are seconds since 1970. */
const firstSecond = { date: 65535, date32: dayCount - epochIndex };
const lastSecond = 4294967295;
/** 1900-01-01 and 2299-12-31, the first and the last second of `datetime64`. */
const leastSecond = -2208988800;
const mostSecond = 10413791999;
const lowest = -(2 ** 63);

/** Numbers as 64-bit integers, in doubles; what does not fit is the lowest one. */
function wholeNumbers(column: ColumnVector, rows: number): Float64Array {
	const result = new Float64Array(rows);
	const { data } = column;
	if (data instanceof BigUint64Array) for (let row = 0; row < rows; row++) result[row] = Number(BigInt.asIntN(64, data[row]!));
	else if (data instanceof BigInt64Array) for (let row = 0; row < rows; row++) result[row] = Number(data[row]!);
	else {
		for (let row = 0; row < rows; row++) {
			const value = Math.trunc(data[row]!);
			result[row] = value >= lowest && value < -lowest ? value : lowest;
		}
	}
	return result;
}

const isNegative = (column: ColumnVector, row: number) => column.data[row]! < 0;

/** Kinds of numbers for which the size decides whether they are days or seconds. */
const wide: readonly string[] = ["u32", "u64", "i32", "i64", "f32", "f64"];

function numbersToDays(column: Column, to: DateType, getZone: () => TimeZone, rows: number): Column {
	const { kind } = column;
	const isDate = to.id === "date";
	if (kind === "i8" || kind === "i16") {
		const days = (convertNumbers(column, "i32", rows) as ColumnVector).data as Int32Array;
		return new ColumnVector(to.kind, isDate ? Uint16Array.from(days, (day) => Math.max(day, 0)) : days);
	}
	if (!wide.includes(kind)) return convertNumbers(column, to.kind, rows);
	const zone = getZone();
	const vector = column as ColumnVector;
	const numbers = wholeNumbers(vector, rows);
	const limit = firstSecond[to.id];
	const days = new Int32Array(rows);
	for (let row = 0; row < rows; row++) {
		const value = numbers[row]!;
		if (isDate && isNegative(vector, row)) days[row] = 0;
		else if (!isDate && kind !== "u64" && vector.data[row]! < minDay) days[row] = minDay;
		else if (vector.data[row]! < limit) days[row] = value;
		else days[row] = zone.dayAt(Math.min(value, lastSecond)) - epochIndex;
	}
	return new ColumnVector(to.kind, isDate ? Uint16Array.from(days) : days);
}

/** Numbers, dates and times into days. The time zone tells on which day a time is. */
export function toDays(column: Column, from: DataType, to: DateType, getZone: () => TimeZone, rows: number): Column {
	if (isDay(from) || isEnum(from)) return convertNumbers(column, to.kind, rows);
	if (from.id !== "datetime" && !isDateTime64(from)) return numbersToDays(column, to, getZone, rows);
	const seconds = isDateTime64(from) ? secondsOfTicks(column, from.scale) : ((column as ColumnVector).data as Uint32Array);
	const days = dayIndexesOfSeconds(seconds, getZone());
	for (let row = 0; row < rows; row++) days[row]! -= epochIndex;
	return new ColumnVector(to.kind, to.id === "date" ? Uint16Array.from(days) : days);
}

/** When days start, in seconds. A `date` that starts before 1970 counts as the next day. */
function dayStarts(column: Column, from: DataType, zone: TimeZone, rows: number): Float64Array {
	const days = (column as ColumnVector).data as Int32Array | Uint16Array;
	const result = new Float64Array(rows);
	const isDate = from.id === "date";
	for (let row = 0; row < rows; row++) {
		const start = zone.dayStart(dayIndex(days[row]!));
		result[row] = isDate && start < 0 ? zone.dayStart(dayIndex(days[row]! + 1)) : start;
	}
	return result;
}

const cut = (seconds: Float64Array): Column => {
	const data = new Uint32Array(seconds.length);
	for (let row = 0; row < data.length; row++) data[row] = seconds[row]!;
	return new ColumnVector("u32", data);
};

/** Numbers, dates and times into `datetime`. Days start where they do in `zone`. */
export function toDateTimes(column: Column, from: DataType, zone: TimeZone, rows: number): Column {
	if (isDay(from)) return cut(dayStarts(column, from, zone, rows));
	if (isDateTime64(from)) return cut(secondsOfTicks(column, from.scale));
	const { kind } = column;
	if (isEnum(from) || (!wide.includes(kind) && kind !== "i8" && kind !== "i16")) return convertNumbers(column, "u32", rows);
	if (kind === "u32") return column;
	const vector = column as ColumnVector;
	const numbers = wholeNumbers(vector, rows);
	const data = new Uint32Array(rows);
	for (let row = 0; row < rows; row++) data[row] = isNegative(vector, row) ? 0 : Math.min(numbers[row]!, lastSecond);
	return new ColumnVector("u32", data);
}

const clamped: readonly (VectorKind | WideKind)[] = ["i8", "i16", "i32", "i64", "u64"];

/** Numbers, dates and times into `datetime64`. Days start where they do in `zone`. */
export function toDateTime64(column: Column, from: DataType, to: DateTime64Type, zone: TimeZone, rows: number): Column {
	if (from.id === "datetime") return seconds64((column as ColumnVector).data as Uint32Array, to.scale);
	if (isDay(from)) {
		const starts = dayStarts(column, from, zone, rows);
		return seconds64(from.id === "date" ? Uint32Array.from(starts, (start) => start >>> 0) : starts, to.scale);
	}
	if (isScaled(from)) return toScaled(column, from, to, rows);
	const kind = column.kind as VectorKind | WideKind;
	if (kind === "f32" || kind === "f64") {
		const { data } = column as ColumnVector;
		const round = kind === "f32" ? Math.fround : (value: number) => value;
		const least = round(leastSecond);
		const most = round(mostSecond);
		const near = Float64Array.from(data as Float64Array, (value) => Math.min(Math.max(value, least), most));
		const source = kind === "f32" ? Float32Array.from(near) : near;
		return toScaled(new ColumnVector(kind, source), kind === "f32" ? types.float32 : types.float64, to, rows);
	}
	if (!clamped.includes(kind)) return toScaled(column, from, to, rows);
	const numbers = wholeNumbers(column as ColumnVector, rows);
	const least = kind === "u64" ? lowest : leastSecond;
	for (let row = 0; row < rows; row++) numbers[row] = Math.max(Math.min(numbers[row]!, mostSecond), least);
	return seconds64(numbers, to.scale);
}

function seconds64(seconds: ArrayLike<number>, scale: number): Column {
	const limit = 2 ** 63 / 10 ** scale;
	for (let row = 0; row < seconds.length; row++) {
		if (seconds[row]! >= limit || seconds[row]! < -limit) throw new DbError("DECIMAL_OVERFLOW", "Decimal math overflow");
	}
	return ticksColumn(seconds, scale);
}
