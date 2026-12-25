import { ColumnVector } from "../columns/index.ts";
import { unitScale } from "../functions/dates/add-interval.ts";
import { moveTimes, windowStarts } from "../functions/dates/windows.ts";
import { MIN_WATERMARK } from "../processors/chunk.ts";
import { type DataType, DateTime64Type, DateTimeType, type IntervalUnit } from "../types/index.ts";
import type { HopWindow, SessionWindow, StreamingWindow, TumbleWindow } from "./windows.ts";

/** Seconds in the units that have the same length on all days. */
const seconds: Partial<Record<IntervalUnit, bigint>> = { second: 1n, minute: 60n, hour: 3600n };

/** Computes with single times in ticks of the time column. */
export class WindowTimes {
	readonly #window: StreamingWindow;
	readonly #type: DataType;

	constructor(window: StreamingWindow) {
		this.#window = window;
		this.#type = window.scale === 0 ? new DateTimeType() : new DateTime64Type(window.scale);
	}

	/** Ticks in a unit, if that is a whole number of them and always the same one. */
	#ticksIn(unit: IntervalUnit): bigint | undefined {
		const { scale } = this.#window;
		const digits = unitScale[unit];
		if (digits !== undefined) return digits <= scale ? 10n ** BigInt(scale - digits) : undefined;
		const length = seconds[unit];
		return length && length * 10n ** BigInt(scale);
	}

	#argument(time: bigint) {
		const column = this.#window.scale === 0 ? ColumnVector.of("u32", [Number(BigInt.asUintN(32, time))]) : ColumnVector.of("i64", [time]);
		return { name: "", type: this.#type, column };
	}

	/** Start of the period of `count` units that a time lies in. */
	start(time: bigint, count: bigint): bigint {
		const { unit, zone } = this.#window;
		return BigInt(windowStarts(this.#argument(time), unit, count, zone).get(0) as number | bigint);
	}

	/** The time `count` units later. The units are those of the window if no others are given. */
	move(time: bigint, count: bigint, unit?: IntervalUnit): bigint {
		return this.mover(count, unit)(time);
	}

	/** {@link move} for many times. */
	mover(count: bigint, unit: IntervalUnit = this.#window.unit): (time: bigint) => bigint {
		const ticks = this.#ticksIn(unit);
		if (ticks === undefined) {
			return (time) => BigInt(moveTimes(this.#argument(time), unit, count, this.#window.zone).get(0) as number | bigint);
		}
		const distance = count * ticks;
		return this.#window.scale === 0 ? (time) => BigInt.asUintN(32, time + distance) : (time) => time + distance;
	}
}

export interface TimeRange {
	readonly start: bigint;
	readonly end: bigint;
}

/** A window, and the pieces of time whose groups belong to it, oldest first. */
export interface WindowOfBuckets extends TimeRange {
	readonly buckets: readonly bigint[];
}

/** Which windows there are, and which of them have ended. Rows are gathered by buckets, which are named by their start or their end. */
export interface WindowRule {
	/** The last window that has ended at a watermark. */
	lastClosed(watermark: bigint): TimeRange | undefined;
	/** Buckets up to this one are not needed any more after all windows that end by the watermark were given. */
	lastExpired(watermark: bigint): bigint;
	/** All windows that have rows, oldest first. `buckets` are in order. */
	windows(buckets: readonly bigint[]): WindowOfBuckets[];
}

export class TumbleRule implements WindowRule {
	readonly #size: bigint;
	readonly #times: WindowTimes;
	readonly #byStart: boolean;

	constructor(window: TumbleWindow, byStart: boolean) {
		this.#size = window.size;
		this.#times = new WindowTimes(window);
		this.#byStart = byStart;
	}

	lastClosed(watermark: bigint): TimeRange | undefined {
		if (watermark <= MIN_WATERMARK) return undefined;
		const end = this.#times.start(watermark, this.#size);
		return end > watermark ? undefined : { start: this.#times.move(end, -this.#size), end };
	}

	lastExpired(watermark: bigint): bigint {
		const last = this.lastClosed(watermark);
		if (!last) return watermark - 1n;
		return this.#byStart ? last.start : last.end;
	}

	windows(buckets: readonly bigint[]): WindowOfBuckets[] {
		return buckets.map((bucket) => {
			const other = this.#times.move(bucket, this.#byStart ? this.#size : -this.#size);
			return this.#byStart ? { start: bucket, end: other, buckets: [bucket] } : { start: other, end: bucket, buckets: [bucket] };
		});
	}
}

export class HopRule implements WindowRule {
	readonly #window: HopWindow;
	readonly #times: WindowTimes;
	readonly #byStart: boolean;

	constructor(window: HopWindow, byStart: boolean) {
		this.#window = window;
		this.#times = new WindowTimes(window);
		this.#byStart = byStart;
	}

	lastClosed(watermark: bigint): TimeRange | undefined {
		if (watermark <= MIN_WATERMARK) return undefined;
		const { slide, size } = this.#window;
		const start = this.#times.start(watermark, slide);
		if (start > watermark) return undefined;
		let end = this.#times.move(start, size);
		while (end > watermark) end = this.#times.move(end, -slide);
		return { start: this.#times.move(end, -size), end };
	}

	lastExpired(watermark: bigint): bigint {
		const last = this.lastClosed(watermark);
		if (!last) return watermark - 1n;
		// The next window begins one slide later, and its first bucket is not the last one to go.
		const { slide, piece } = this.#window;
		return this.#times.move(last.start, this.#byStart ? slide - piece : slide);
	}

	windows(buckets: readonly bigint[]): WindowOfBuckets[] {
		if (buckets.length === 0) return [];
		const { slide, size, piece } = this.#window;
		const times = this.#times;
		const lastWith = (bucket: bigint): bigint => times.start(this.#byStart ? bucket : bucket - 1n, slide);
		let start = lastWith(buckets[buckets.length - 1]!);
		let end = times.move(start, size);
		const windows: WindowOfBuckets[] = [];
		for (;;) {
			const first = this.#byStart ? start : times.move(start, piece);
			const last = this.#byStart ? times.move(end, -piece) : end;
			if (buckets[0]! > last) break;
			const own = buckets.filter((bucket) => bucket >= first && bucket <= last);
			if (own.length > 0) windows.push({ start, end, buckets: own });
			// Times without rows may be long.
			const before = own.length > 0 ? times.move(start, -slide) : lastWith(buckets.findLast((bucket) => bucket < first)!);
			if (before >= start) break;
			start = before;
			end = times.move(start, size);
		}
		return windows.reverse();
	}
}

export const windowRule = (window: Exclude<StreamingWindow, SessionWindow>, byStart: boolean): WindowRule =>
	window.kind === "tumble" ? new TumbleRule(window, byStart) : new HopRule(window, byStart);
