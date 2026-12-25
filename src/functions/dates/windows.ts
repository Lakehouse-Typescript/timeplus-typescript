/** Start and end of the windows of `tumble` and `hop`, and the checks of their sizes. */
import { type Column, ColumnConst, ColumnVector } from "../../columns/index.ts";
import { epochIndex } from "../../common/days.ts";
import { DbError } from "../../common/errors.ts";
import type { TimeZone } from "../../common/time-zone.ts";
import { type IntervalUnit, isDateTime64, types } from "../../types/index.ts";
import type { Argument } from "../function.ts";
import { addInterval, unitScale } from "./add-interval.ts";
import { deltasOf } from "./deltas.ts";
import { putTicks } from "./moments.ts";
import { dayPeriod, dayUnits, daysOf, roundDays, roundTimes, roundToDays } from "./round-interval.ts";
import { roundSeconds, timesColumn } from "./round.ts";

const hour = 3600;

const floorDivide = (a: bigint, b: bigint) => (a - (((a % b) + b) % b)) / b;

/** Rounds ticks down to a multiple of `step`. */
function roundTicksDown({ data, words }: ColumnVector, step: number): ColumnVector {
	const result = new ColumnVector("i64", new BigInt64Array(data.length));
	const wideStep = BigInt(step);
	for (let row = 0; row < data.length; row++) {
		const ticks = words[2 * row + 1]! * 0x1_0000_0000 + (words[2 * row]! >>> 0);
		if (Number.isSafeInteger(ticks)) putTicks(result.words, row, 0, Math.floor(ticks / step) * step, 1);
		else (result.data as BigInt64Array)[row] = floorDivide(data[row] as bigint, wideStep) * wideStep;
	}
	return result;
}

/** Windows of a number of parts of a second, which have `digits` digits after its point. */
function partsOfSecond(moment: Argument, digits: number, count: bigint, zone: TimeZone): Column {
	const { column, type } = moment;
	const perSecond = 10n ** BigInt(digits);
	const isEven = perSecond % count === 0n;
	const times = column.full() as ColumnVector;
	const scale = isDateTime64(type) ? type.scale : 0;
	if (isEven && !isDateTime64(type)) return times;
	if (isEven && scale >= digits) return roundTicksDown(times, Number(count) * 10 ** (scale - digits));
	// Windows that do not fit into a second start with each hour. Proton takes the ticks for parts of the unit when it looks for the hour.
	const ticks = isDateTime64(type) ? (times.data as BigInt64Array) : BigInt64Array.from(times.data as Uint32Array, BigInt);
	const perHourTick = isDateTime64(type) ? perSecond : 1n;
	const seconds = Float64Array.from(ticks, (value) => Number(value / perHourTick));
	const hours = isEven ? undefined : roundSeconds(seconds, hour, zone.wholeHours, zone, false);
	const finer = 10n ** BigInt(Math.max(digits - scale, 0));
	const step = count * 10n ** BigInt(Math.max(scale - digits, 0));
	const starts = ticks.map((value, row) => {
		const from = hours ? BigInt(hours[row]!) * perHourTick : 0n;
		return from + (floorDivide((value - from) * finer, step) * step) / finer;
	});
	return isDateTime64(type) ? new ColumnVector("i64", starts) : new ColumnVector("u32", Uint32Array.from(starts, Number));
}

/** Start of the window of `count` units in which each time lies. The times are `datetime` or `datetime64`, and so are the results. */
export function windowStarts(moment: Argument, unit: IntervalUnit, count: bigint, zone: TimeZone): Column {
	if (count <= 0n) throw new DbError("BAD_ARGUMENTS", `Invalid window interval '${count}', it must be a positive integer`);
	if (moment.column.size === 0) return moment.type.createColumn();
	const digits = unitScale[unit];
	if (digits !== undefined) return partsOfSecond(moment, digits, count, zone);
	if (unit === "day") return timesColumn(roundToDays(moment, count, zone), moment.type);
	if (!dayUnits.has(unit)) return timesColumn(roundTimes(moment, unit, count, zone), moment.type);
	const start = dayPeriod(unit, count);
	const days = isDateTime64(moment.type) ? daysOf(moment, zone).map(start) : (roundDays(moment, unit, count, zone).data as Uint16Array);
	const dayStart = isDateTime64(moment.type)
		? (index: number) => zone.dayStart(index)
		: (day: number) => zone.dayStartSince1970(day + epochIndex);
	return timesColumn(Float64Array.from(days, dayStart), moment.type);
}

/** Moves times by a number of units, for the end of a window or the start of the next one. The type stays, so that smaller parts are cut. */
export function moveTimes(moment: Argument, unit: IntervalUnit, count: bigint, zone: TimeZone): Column {
	const { column, type } = moment;
	const digits = unitScale[unit];
	if (digits === undefined) {
		return addInterval(moment, deltasOf(new ColumnConst(types.int64.columnOf([count]), column.size)), unit, zone);
	}
	const { data } = column.full() as ColumnVector;
	if (!isDateTime64(type)) {
		const seconds = Number(count / 10n ** BigInt(digits));
		return new ColumnVector(
			"u32",
			(data as Uint32Array).map((time) => time + seconds),
		);
	}
	const ticks = (count * 10n ** BigInt(Math.max(type.scale - digits, 0))) / 10n ** BigInt(Math.max(digits - type.scale, 0));
	const low = Number(BigInt.asUintN(32, ticks));
	const high = Number(BigInt.asIntN(32, ticks >> 32n));
	const result = new ColumnVector("i64", new BigInt64Array(data.length));
	const { words } = column.full() as ColumnVector;
	for (let at = 0; at < words.length; at += 2) {
		const sum = (words[at]! >>> 0) + low;
		result.words[at] = sum;
		result.words[at + 1] = words[at + 1]! + high + (sum >= 0x1_0000_0000 ? 1 : 0);
	}
	return result;
}

/** Start and end of the windows of `count` units in which the times lie, as `tumble` adds them. */
export function windowsOf(moment: Argument, unit: IntervalUnit, count: bigint, zone: TimeZone): { starts: Column; ends: Column } {
	const starts = windowStarts(moment, unit, count, zone);
	return { starts, ends: moveTimes({ ...moment, column: starts }, unit, count, zone) };
}

/** Digits after the point of a second that times need for windows of `count` units. */
export function intervalScale(unit: IntervalUnit, count: bigint): number {
	let scale = unitScale[unit] ?? 0;
	for (let power = 10n; scale > 0 && count % power === 0n; power *= 10n) scale--;
	return scale;
}

const largestDivisor = (a: bigint, b: bigint): bigint => (b === 0n ? a : largestDivisor(b, a % b));

/** Throws if times with `timeScale` digits cannot be put into windows of this size, or if there is no whole number of them in an hour. */
export function checkWindow(kind: "tumble" | "hop", unit: IntervalUnit, count: bigint, timeScale: number): void {
	const [size, windows] = kind === "hop" ? ["slide", "slides"] : ["window", "windows"];
	const scale = intervalScale(unit, count);
	if (scale > timeScale) {
		const message = `the ${size} scale '${scale}' cannot exceed the event time scale '${timeScale}' in ${kind} function`;
		throw new DbError("BAD_ARGUMENTS", `Invalid ${size} interval, ${message}`);
	}
	const digits = unitScale[unit];
	if (digits !== undefined && (3600n * 10n ** BigInt(digits)) % count !== 0n) {
		const message = `one hour must have an integer number of ${windows} in ${kind} function`;
		throw new DbError("BAD_ARGUMENTS", `Invalid ${size} interval, ${message}`);
	}
}

export interface WindowSize {
	readonly unit: IntervalUnit;
	readonly count: bigint;
}

/** Checks the two sizes of `hop`. Gives the size of the pieces that all windows are made of. */
export function checkHop(slide: WindowSize, window: WindowSize, timeScale: number): WindowSize {
	if (slide.unit !== window.unit) throw new DbError("BAD_ARGUMENTS", "Illegal type of window and hop column of function hop must be same");
	if (slide.count > window.count) {
		throw new DbError("BAD_ARGUMENTS", "Slide size shall be less than or equal to window size in hop function");
	}
	checkWindow("hop", slide.unit, slide.count, timeScale);
	return { unit: slide.unit, count: largestDivisor(slide.count, window.count) };
}
