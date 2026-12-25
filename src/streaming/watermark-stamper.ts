import type { ColumnVector } from "../columns/index.ts";
import type { ByteReader, ByteWriter } from "../common/bytes.ts";
import { DbError } from "../common/errors.ts";
import { type Chunk, MIN_WATERMARK, TIMEOUT_WATERMARK, type Watermark } from "../processors/chunk.ts";
import type { Clock } from "./clock.ts";
import type { EmitInterval, EmitParams } from "./emit-params.ts";
import { HopRule, WindowTimes } from "./window-times.ts";

/** There has been no event yet. */
export const NO_WATERMARK: Watermark = MIN_WATERMARK - 1n;

const milliseconds: Partial<Record<EmitInterval["unit"], number>> = {
	nanosecond: 1e-6,
	microsecond: 1e-3,
	millisecond: 1,
	second: 1000,
	minute: 60_000,
	hour: 3_600_000,
	day: 86_400_000,
};

function lengthOf(interval: EmitInterval, title: string): number {
	const unit = milliseconds[interval.unit];
	if (unit === undefined) {
		const name = interval.unit[0]!.toUpperCase() + interval.unit.slice(1);
		throw new DbError("NOT_IMPLEMENTED", `The maximum interval kind of ${title} is day, but got ${name}`);
	}
	return Number(interval.count) * unit;
}

/** How watermarks are made, for all inputs and groups of a query. */
export class StampingRules {
	readonly emit: EmitParams;
	readonly clock: Clock;
	/** Milliseconds. */
	readonly period: number | undefined;
	readonly timeout: number | undefined;
	readonly #times: WindowTimes | undefined;
	readonly #hop: HopRule | undefined;
	/** Says how many rows have come too late. */
	readonly report: (message: string) => void;

	constructor(emit: EmitParams, clock: Clock, report: (message: string) => void = () => {}) {
		this.emit = emit;
		this.clock = clock;
		this.report = report;
		this.period = emit.period && lengthOf(emit.period, "streaming periodic emit policy");
		this.timeout = emit.timeout && lengthOf(emit.timeout, "emit timeout");
		this.#times = emit.window && new WindowTimes(emit.window);
		this.#hop = emit.window?.kind === "hop" ? new HopRule(emit.window, true) : undefined;
	}

	/** Up to where windows are closed by an event. For `tumble` and `hop`, rows may come in any order within the same window. */
	watermarkOf(time: bigint): Watermark {
		const { window, delay } = this.emit;
		const reached = delay ? this.#times!.move(time, -delay.count, delay.unit) : time;
		if (window!.kind === "tumble") return this.#times!.start(reached, window!.size);
		if (window!.kind === "hop") return this.#hop!.lastClosed(reached)?.end ?? MIN_WATERMARK;
		return reached;
	}
}

/** Milliseconds between two messages about late rows. */
const reportPause = 5000;

/** Follows the time of the rows of one input, or of one group of `PARTITION BY`, and marks its chunks. */
export class WatermarkStamper {
	readonly #rules: StampingRules;
	#nextPeriodic: number | undefined;
	#nextTimeout: number | undefined;
	#lastReport = Number.NEGATIVE_INFINITY;
	#reported = 0;
	/** The latest time of all rows. */
	#latest: bigint = NO_WATERMARK;
	#watermark: Watermark = MIN_WATERMARK;
	#late = 0;

	constructor(rules: StampingRules, start: number = rules.clock()) {
		this.#rules = rules;
		if (rules.period !== undefined) this.#nextPeriodic = start + rules.period;
		if (rules.timeout !== undefined) this.#nextTimeout = start + rules.timeout;
	}

	get #usesEvents(): boolean {
		return this.#rules.emit.window !== undefined;
	}

	/** Without windows the watermark only says that a result is wanted, and any number that grows will do. */
	get #now(): Watermark {
		return BigInt(Math.floor(this.#rules.clock() * 1e6));
	}

	/** Leaves late rows out and puts the watermark on a chunk that has none. `times` are those of its rows. */
	process(chunk: Chunk, times: ColumnVector | undefined): Chunk {
		return this.#stampTimeout(this.#stampPeriodic(chunk.rows > 0 ? this.#stampRows(chunk, times) : chunk));
	}

	/** For the chunk after one that is `consecutive`. The rows may have been filtered out, but the ones before still wait for the result. */
	processConsecutive(chunk: Chunk, times: ColumnVector | undefined): Chunk {
		const isEmptyUpdate = this.#rules.emit.mode === "on update" && chunk.rows === 0;
		return isEmptyUpdate ? this.#stampUpdate(chunk) : this.process(chunk, times);
	}

	/** Old rows, for which no results are given yet. */
	processMuted(chunk: Chunk, times: ColumnVector | undefined): Chunk {
		if (chunk.rows > 0 && this.#usesEvents) {
			const latest = largest(times!);
			if (latest > this.#latest) this.#latest = latest;
		}
		return this.#stampTimeout(chunk);
	}

	/** The end of the old rows. */
	processUnmuted(chunk: Chunk): Chunk {
		let result = chunk;
		if (this.#usesEvents && this.#latest !== NO_WATERMARK) {
			this.#watermark = this.#rules.watermarkOf(this.#latest);
			result = chunk.withContext({ watermark: this.#watermark });
		}
		return this.#stampPeriodic(this.#stampUpdate(result));
	}

	#stampRows(chunk: Chunk, times: ColumnVector | undefined): Chunk {
		return this.#stampUpdate(this.#usesEvents ? this.#dropLate(chunk, times!) : chunk);
	}

	#dropLate(chunk: Chunk, times: ColumnVector): Chunk {
		// Each row of a session moves the watermark for the ones behind it.
		const isSession = this.#rules.emit.window!.kind === "session";
		const { mask, late, latest } = findLate(times, this.#watermark, this.#latest, isSession);
		this.#latest = latest;
		const watermark = this.#rules.watermarkOf(latest);
		const isLater = watermark > this.#watermark;
		if (isLater) this.#watermark = watermark;
		let result = chunk;
		if (late > 0) {
			this.#late += late;
			const rows = chunk.rows - late;
			result = chunk.with(
				chunk.columns.map((column) => column.full().filter(mask!, rows)),
				rows,
			);
			this.#report();
		}
		return isLater ? result.withContext({ watermark }) : result;
	}

	#stampUpdate(chunk: Chunk): Chunk {
		if (this.#rules.emit.mode !== "on update" || chunk.context?.watermark !== undefined) return chunk;
		return chunk.withContext({ watermark: this.#usesEvents ? this.#watermark : this.#now });
	}

	#stampPeriodic(chunk: Chunk): Chunk {
		if (this.#nextPeriodic === undefined) return chunk;
		const now = this.#rules.clock();
		if (now < this.#nextPeriodic) return chunk.context?.watermark === undefined ? chunk : chunk.withContext({ watermark: undefined });
		this.#nextPeriodic = now + this.#rules.period!;
		return chunk.withContext({ watermark: this.#usesEvents ? this.#watermark : this.#now });
	}

	#stampTimeout(chunk: Chunk): Chunk {
		if (this.#nextTimeout === undefined) return chunk;
		const now = this.#rules.clock();
		if (chunk.rows > 0) this.#nextTimeout = now + this.#rules.timeout!;
		if (now < this.#nextTimeout) return chunk;
		this.#watermark = this.#latest + 1n;
		this.#nextTimeout = now + this.#rules.timeout!;
		return chunk.withContext({ watermark: TIMEOUT_WATERMARK });
	}

	#report(): void {
		const now = this.#rules.clock();
		if (now - this.#lastReport < reportPause) return;
		const { report } = this.#rules;
		report(`Found ${this.#late - this.#reported} late events for data (total=${this.#late}). Last projected watermark=${this.#watermark}`);
		this.#lastReport = now;
		this.#reported = this.#late;
	}

	save(output: ByteWriter): void {
		output.u64(this.#latest);
		output.u64(this.#watermark);
		output.varUInt(this.#late);
	}

	load(input: ByteReader): void {
		this.#latest = input.i64();
		this.#watermark = input.i64();
		this.#late = input.varUInt();
		this.#reported = this.#late;
	}
}

interface LateRows {
	/** 0 for each late row. */
	readonly mask: Uint8Array | undefined;
	readonly late: number;
	/** The latest time so far. */
	readonly latest: bigint;
}

const low = (value: bigint): number => Number(BigInt.asUintN(32, value));
const high = (value: bigint): number => Number(BigInt.asIntN(32, value >> 32n));
const join = (top: number, bottom: number): bigint => (BigInt(top) << 32n) | BigInt(bottom);

const largest = (times: ColumnVector): bigint => findLate(times, NO_WATERMARK, NO_WATERMARK, false).latest;

/** Finds rows with times before the watermark, and the latest time. If `moves` is set, each new latest time is the watermark from then on. */
function findLate(times: ColumnVector, watermark: Watermark, before: bigint, moves: boolean): LateRows {
	const { data } = times;
	const rows = data.length;
	let mask: Uint8Array | undefined;
	let late = 0;
	if (data instanceof Uint32Array) {
		// As a number the watermark is exact, except before the first row, where nothing is less.
		let limit = Number(watermark);
		let latest = Number(before);
		for (let row = 0; row < rows; row++) {
			const time = data[row]!;
			if (time > latest) {
				latest = time;
				if (moves) limit = time;
			}
			if (time >= limit) continue;
			mask ??= new Uint8Array(rows).fill(1);
			mask[row] = 0;
			late++;
		}
		return { mask, late, latest: latest < 0 ? before : BigInt(latest) };
	}
	const { words } = times;
	let limitLow = low(watermark);
	let limitHigh = high(watermark);
	let latestLow = low(before);
	let latestHigh = high(before);
	for (let row = 0; row < rows; row++) {
		const top = words[2 * row + 1]!;
		const bottom = words[2 * row]! >>> 0;
		if (top > latestHigh || (top === latestHigh && bottom > latestLow)) {
			latestHigh = top;
			latestLow = bottom;
			if (moves) {
				limitHigh = top;
				limitLow = bottom;
			}
		}
		if (top > limitHigh || (top === limitHigh && bottom >= limitLow)) continue;
		mask ??= new Uint8Array(rows).fill(1);
		mask[row] = 0;
		late++;
	}
	return { mask, late, latest: join(latestHigh, latestLow) };
}
