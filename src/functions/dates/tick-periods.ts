import type { Column, ColumnVector } from "../../columns/index.ts";
import { SplitTicks, ticksPerSecond } from "../../common/date-text.ts";

/** Seconds for all of which a function gives the same value. Empty if that is only known for one moment. */
export interface Period {
	start: number;
	end: number;
	value: number;
}

/** With this scale and smaller ones, times of today are whole numbers that a double can hold. */
const largestScale = 6;
const wordSpan = 2 ** 32;
/** Turned around, the first bit makes that low words compare as signed numbers, which is faster. */
const firstBit = 0x8000_0000 | 0;
const split = new SplitTicks();

/**
 * Fills `result` with what `find` says about each of the `datetime64` values, whose seconds are rounded down, or towards 1970 with
 * `towardsZero`. Rows that follow each other are mostly in the same period, and then a look at the words of the number is enough. Returns
 * false if the scale is too large for that.
 */
export function fillByPeriods(
	column: Column,
	scale: number,
	towardsZero: boolean,
	result: Uint32Array | Int32Array,
	find: (seconds: number, period: Period, row: number) => void,
): boolean {
	if (scale > largestScale) return false;
	const { words } = column.full() as ColumnVector;
	const perSecond = ticksPerSecond[scale]!;
	const period: Period = { start: 0, end: 0, value: 0 };
	let value = 0;
	// The first and the last low word of the period if the high word is `high`, with the first bit turned around.
	let high = 0;
	let first = 1;
	let last = 0;
	for (let row = 0; row < result.length; row++) {
		const place = words[2 * row]! ^ firstBit;
		const nextHigh = words[2 * row + 1]!;
		if (nextHigh !== high || place < first || place > last) {
			const low = words[2 * row]! >>> 0;
			high = nextHigh;
			first = 1;
			last = 0;
			if (high > -0x20_0000 && high < 0x20_0000) {
				const ticks = high * wordSpan + low;
				find(towardsZero ? Math.trunc(ticks / perSecond) + 0 : Math.floor(ticks / perSecond), period, row);
				// Before 1970 it depends on the rounding which ticks belong to it.
				if (period.start >= 0 && period.end > period.start) {
					first = Math.max(0, period.start * perSecond - high * wordSpan) ^ firstBit;
					last = (Math.min(wordSpan, period.end * perSecond - high * wordSpan) - 1) ^ firstBit;
				}
			} else {
				split.set(low, high, scale);
				find(towardsZero && split.seconds < 0 && split.ticks > 0 ? split.seconds + 1 : split.seconds, period, row);
			}
			value = period.value;
		}
		result[row] = value;
	}
	return true;
}
