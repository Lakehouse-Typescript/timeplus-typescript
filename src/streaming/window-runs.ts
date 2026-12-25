import { type Column, ColumnVector } from "../columns/index.ts";
import type { TimeZone } from "../common/time-zone.ts";
import { windowsOf } from "../functions/dates/windows.ts";
import type { DataType, IntervalUnit } from "../types/index.ts";

interface Span {
	readonly start: bigint;
	readonly end: bigint;
	readonly startLow: number;
	readonly startHigh: number;
	readonly endLow: number;
	readonly endHigh: number;
}

/** Windows that are kept, for rows that jump between a few of them. */
const KEPT = 8;

const low = (value: bigint): number => Number(BigInt.asUintN(32, value));
const high = (value: bigint): number => Number(BigInt.asIntN(32, value >> 32n));

/**
 * Start and end of the windows of many times. Rows of a stream come almost in the order of their times, so that most of them are in the
 * window of the row before: then only the first row of each run needs the calendar.
 */
export class WindowRuns {
	readonly #unit: IntervalUnit;
	readonly #count: bigint;
	readonly #zone: TimeZone;
	readonly #ticksPerSecond: number;
	/** The last ones that were found. */
	readonly #spans: Span[] = [];
	#next = 0;

	constructor(unit: IntervalUnit, count: bigint, zone: TimeZone, scale: number) {
		this.#unit = unit;
		this.#count = count;
		this.#zone = zone;
		this.#ticksPerSecond = 10 ** scale;
	}

	windows(type: DataType, times: ColumnVector): { starts: Column; ends: Column } {
		return this.#byRuns(type, times) ?? this.#each(type, times);
	}

	#each(type: DataType, column: ColumnVector): { starts: Column; ends: Column } {
		return windowsOf({ name: "", type, column }, this.#unit, this.#count, this.#zone);
	}

	/** Gives nothing if there are too many runs, or if a window is not simply the time from its start to its end. */
	#byRuns(type: DataType, times: ColumnVector): { starts: Column; ends: Column } | undefined {
		const { data } = times;
		const rows = data.length;
		const isLong = data instanceof BigInt64Array;
		const words = isLong ? times.words : (data as Uint32Array);
		const starts = isLong ? new BigInt64Array(rows) : new Uint32Array(rows);
		const ends = isLong ? new BigInt64Array(rows) : new Uint32Array(rows);
		let left = 16 + (rows >> 5);
		for (let row = 0; row < rows; ) {
			if (left-- === 0) return undefined;
			const span = this.#spanOf(type, times, row);
			if (!span) return undefined;
			const next = isLong ? endOfRun(words as Int32Array, row + 1, rows, span) : endOfShortRun(words as Uint32Array, row + 1, rows, span);
			if (isLong) {
				(starts as BigInt64Array).fill(span.start, row, next);
				(ends as BigInt64Array).fill(span.end, row, next);
			} else {
				(starts as Uint32Array).fill(span.startLow, row, next);
				(ends as Uint32Array).fill(span.endLow, row, next);
			}
			row = next;
		}
		const kind = isLong ? "i64" : "u32";
		return { starts: new ColumnVector(kind, starts), ends: new ColumnVector(kind, ends) };
	}

	#spanOf(type: DataType, times: ColumnVector, row: number): Span | undefined {
		const time = BigInt(times.data[row]!);
		const spans = this.#spans;
		for (const span of spans) if (time >= span.start && time < span.end) return span;
		const span = this.#find(type, times.kind as "i64" | "u32", time);
		if (!span) return undefined;
		spans[this.#next] = span;
		this.#next = (this.#next + 1) % KEPT;
		return span;
	}

	#find(type: DataType, kind: "i64" | "u32", time: bigint): Span | undefined {
		const windowOf = (at: bigint): [start: bigint, end: bigint] => {
			const { starts, ends } = this.#each(type, ColumnVector.of(kind, [kind === "i64" ? at : Number(at)]));
			return [BigInt(starts.get(0) as number | bigint), BigInt(ends.get(0) as number | bigint)];
		};
		const [start, end] = windowOf(time);
		if (time < start || time >= end) return undefined;
		if (windowOf(start)[0] !== start || windowOf(end - 1n)[0] !== start) return undefined;
		// When the clock is changed, parts of an hour may be in another window.
		const offsetAt = (at: bigint): number => this.#zone.offsetAt(Math.floor(Number(at) / this.#ticksPerSecond));
		if (offsetAt(start) !== offsetAt(end - 1n)) return undefined;
		return { start, end, startLow: low(start), startHigh: high(start), endLow: low(end), endHigh: high(end) };
	}
}

/** The first row from `row` on whose time is not in the window. Times are pairs of words. */
function endOfRun(words: Int32Array, row: number, rows: number, { startLow, startHigh, endLow, endHigh }: Span): number {
	for (; row < rows; row++) {
		const bottom = words[2 * row]! >>> 0;
		const top = words[2 * row + 1]!;
		if (top < startHigh || (top === startHigh && bottom < startLow) || top > endHigh || (top === endHigh && bottom >= endLow)) break;
	}
	return row;
}

function endOfShortRun(times: Uint32Array, row: number, rows: number, { startLow, endLow }: Span): number {
	while (row < rows && times[row]! >= startLow && times[row]! < endLow) row++;
	return row;
}
