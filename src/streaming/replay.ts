import type { Header } from "../common/block.ts";
import { stringToBytes } from "../common/bstr.ts";
import { ByteReader } from "../common/bytes.ts";
import { parseDateTime64BestEffort } from "../common/date-best-effort.ts";
import { DbError } from "../common/errors.ts";
import type { Settings } from "../common/settings.ts";
import { TimeZone } from "../common/time-zone.ts";
import { sequenceColumn } from "../interpreter/rewrite/walk.ts";
import type { Chunk } from "../processors/chunk.ts";
import { type Next, Operator } from "../processors/operator.ts";
import type { PipelineModel } from "../processors/pipeline-model.ts";
import type { PlanStep } from "../processors/plan.ts";
import { TransformStep } from "../processors/steps/step.ts";
import type { Table } from "../storage/table.ts";
import { isDateTime, isDateTime64 } from "../types/index.ts";
import { type Clock, steadyClock } from "./clock.ts";

export interface ReplayOptions {
	/** 1 is as fast as the rows came in. */
	readonly speed: number;
	/** The column with the time that the pauses are taken from. */
	readonly timeColumn: string;
	/** The last sequence number of each shard; rows after it are new ones. */
	readonly lastSequences: readonly number[];
	/** The first pause begins here instead of at the first row. */
	readonly start?: string | undefined;
	/** The rows end before this time. */
	readonly end?: string | undefined;
}

/** What the settings say about a query over a table. */
export function replayOptions(table: Table, settings: Settings): ReplayOptions {
	const { lastSequences } = table;
	if (!lastSequences) {
		throw new DbError("NOT_IMPLEMENTED", "Replay Stream is only support append-only stream and external stream Kafka");
	}
	const timeColumn = settings.string("replay_time_column");
	const type = (table.queryMetadata.columns.get(timeColumn) ?? table.virtuals.find(({ name }) => name === timeColumn))?.type;
	if (!type) throw new DbError("INVALID_SETTING_VALUE", `Not found replay column ${timeColumn} in stream`);
	if (timeColumn !== "_tp_append_time" && !isDateTime(type) && !isDateTime64(type)) {
		throw new DbError("INVALID_SETTING_VALUE", `The setting replay_time_column must be DateTime64 or DateTim32 type, but got ${type.name}`);
	}
	return {
		speed: settings.number("replay_speed"),
		timeColumn,
		lastSequences,
		start: settings.string("replay_start_time"),
		end: settings.string("replay_end_time"),
	};
}

/** Gives the old rows of a stream at the speed at which they came in, for the setting `replay_speed`. */
export class ReplayStep extends TransformStep {
	readonly name = "ReplayStep";
	readonly options: ReplayOptions;

	constructor(input: PlanStep, options: ReplayOptions) {
		super(input);
		this.options = options;
	}

	get traits() {
		return { distinct: true, sorting: true, singleStream: false, streams: true, rows: false };
	}

	build([input]: readonly Operator[]): Operator {
		return new ReplayTransform(input!, this.options);
	}

	override modelPipeline([input]: readonly PipelineModel[]): PipelineModel {
		const { options, header } = this;
		if (input!.streams !== options.lastSequences.length) {
			throw new DbError("LOGICAL_ERROR", "Input Stream is not equal to the shard's num");
		}
		boundsOf(header, options);
		return input!.simple("ReplayStreamTransform", header);
	}
}

/** The times where the rows begin and end, in the unit of the column, and how many digits of a second that has. */
function boundsOf(header: Header, { timeColumn, start, end }: ReplayOptions): { scale: number; start?: number; end?: number } {
	const type = header.find(({ name }) => name === timeColumn)!.type;
	const hasZone = isDateTime(type) || isDateTime64(type);
	const zone = TimeZone.get(hasZone ? type.timeZone : "UTC");
	const scale = isDateTime64(type) ? type.scale : isDateTime(type) ? 0 : 3;
	const read = (text: string): number => Number(parseDateTime64BestEffort(new ByteReader(stringToBytes(text)), scale, zone));
	return { scale, ...(start && { start: read(start) }), ...(end && { end: read(end) }) };
}

/** Rows with the same time that came together, and when they are due. */
interface Piece {
	readonly chunk: Chunk;
	readonly time: number;
	/** The last piece of rows that came together. */
	readonly isLast: boolean;
}

/** The rows of one shard. */
interface Shard {
	readonly lastSequence: number;
	readonly pieces: Piece[];
	/** The piece that is given next. */
	next: { readonly chunk: Chunk; readonly due: number } | undefined;
	/** The time of the last rows, in the unit of the column. */
	time: number | undefined;
	/** When the last rows were due. */
	due: number | undefined;
	/** All old rows were given, so that the others need not wait. */
	isLive: boolean;
	isEnded: boolean;
}

type Answer = { readonly chunk: Chunk | undefined } | { readonly error: unknown };

/** Calls `done` after so many milliseconds. Returns what stops that. */
export type Alarm = (milliseconds: number, done: () => void) => () => void;

/** Timers cannot run for longer than this. */
const longestPause = 2 ** 31 - 1;

const timerAlarm: Alarm = (milliseconds, done) => {
	const timer = setTimeout(done, Math.min(milliseconds, longestPause));
	return () => clearTimeout(timer);
};

/** So many pieces wait at most before no more are read. Shards wait on their own, so one must not keep another from being read. */
const mostWaiting = 10_000;

/** Rounds halves away from zero. */
const round = (value: number): number => (value < 0 ? -Math.round(-value) : Math.round(value));

/** Holds rows back until as much time has passed as there was between them and the ones before. Rows that go back in time are left out. */
export class ReplayTransform extends Operator {
	readonly name = "ReplayStreamTransform";
	readonly #input: Operator;
	readonly #speed: number;
	readonly #clock: Clock;
	readonly #alarm: Alarm;
	readonly #timePosition: number;
	readonly #sequencePosition: number;
	/** Microseconds in the unit of the time column. */
	readonly #unit: number;
	readonly #end: number | undefined;
	readonly #shards: readonly Shard[];
	#waiting = 0;
	#asked: Promise<void> | undefined;
	#answer: Answer | undefined;
	/** Comes after all rows that wait now: a request to save states. */
	#barrier: Chunk | undefined;
	#inputEnded = false;
	#stopPause: (() => void) | undefined;
	#isClosed = false;

	constructor(input: Operator, options: ReplayOptions, clock: Clock = steadyClock, alarm: Alarm = timerAlarm) {
		super(input.header, [input]);
		const { speed, timeColumn, lastSequences } = options;
		const { scale, start, end } = boundsOf(input.header, options);
		const place = (name: string): number => input.header.findIndex((column) => column.name === name);
		this.#input = input;
		this.#speed = Math.fround(speed);
		this.#clock = clock;
		this.#alarm = alarm;
		this.#timePosition = place(timeColumn);
		this.#sequencePosition = place(sequenceColumn);
		this.#unit = 10 ** (6 - scale);
		this.#end = end;
		const isEnded = start !== undefined && end !== undefined && start > end;
		this.#shards = lastSequences.map((lastSequence) => {
			return { lastSequence, pieces: [], next: undefined, time: start, due: undefined, isLive: false, isEnded };
		});
	}

	next(): Next {
		const isIdle = !this.#asked && !this.#answer && !this.#barrier && !this.#inputEnded && !this.#isClosed;
		const isLive = isIdle && this.#shards.every(({ isLive, next, pieces }) => isLive && !next && pieces.length === 0);
		return isLive ? this.#input.next() : this.#next();
	}

	async #next(): Promise<Chunk | undefined> {
		while (!this.#isClosed && !this.#shards.every(({ isEnded }) => isEnded)) {
			const first = this.#firstDue();
			const pause = first ? first.next!.due - this.#clock() : Number.POSITIVE_INFINITY;
			if (first && pause <= 0) return this.#give(first);
			if (!first && this.#barrier) {
				const chunk = this.#barrier;
				this.#barrier = undefined;
				return chunk;
			}
			const canRead = !this.#inputEnded && !this.#barrier && (!first || (this.#shards.length > 1 && this.#waiting < mostWaiting));
			if (!canRead && !first) return undefined;
			if (canRead) this.#ask();
			if (!this.#answer) await this.#wait(canRead ? this.#asked : undefined, pause);
			const answer = this.#answer;
			if (!answer) continue;
			this.#answer = undefined;
			if ("error" in answer) throw answer.error;
			const { chunk } = answer;
			if (!chunk) this.#inputEnded = true;
			else if (this.#take(chunk)) return chunk;
		}
		return undefined;
	}

	/** Waits for the input, or until rows are due. */
	async #wait(asked: Promise<void> | undefined, pause: number): Promise<void> {
		const pauses =
			pause === Number.POSITIVE_INFINITY
				? undefined
				: new Promise<void>((resolve) => {
						const stop = this.#alarm(pause, resolve);
						this.#stopPause = () => {
							stop();
							resolve();
						};
					});
		await (asked && pauses ? Promise.race([asked, pauses]) : (asked ?? pauses));
		this.#stopPause?.();
		this.#stopPause = undefined;
	}

	#ask(): void {
		if (this.#asked || this.#answer) return;
		const next = this.#input.next();
		if (!(next instanceof Promise)) {
			this.#answer = { chunk: next };
			return;
		}
		const settle = (answer: Answer): void => {
			this.#asked = undefined;
			this.#answer = answer;
		};
		this.#asked = next.then(
			(chunk) => settle({ chunk }),
			(error) => settle({ error }),
		);
	}

	/** Puts rows in their line. Returns true if the chunk need not wait. */
	#take(chunk: Chunk): boolean {
		const { rows, context } = chunk;
		if (rows === 0) {
			if (!context?.checkpoint) return true;
			this.#barrier = chunk;
			return false;
		}
		const shard = this.#shards[context?.input ?? 0]!;
		if (shard.isEnded) return false;
		if (shard.isLive && shard.pieces.length === 0) return true;
		this.#split(chunk, shard.pieces);
		return false;
	}

	/** Cuts rows where the time changes. If the first and the last row have the same time, the rows stay together. */
	#split(chunk: Chunk, pieces: Piece[]): void {
		const times = chunk.columns[this.#timePosition]!.full();
		const timeOf = (row: number): number => Number(times.get(row));
		const { rows } = chunk;
		const isWhole = timeOf(0) === timeOf(rows - 1);
		let start = 0;
		for (let row = 1; row <= rows; row++) {
			if (row < rows && (isWhole || timeOf(row) === timeOf(start))) continue;
			pieces.push({ chunk: chunk.slice(start, row), time: timeOf(start), isLast: row === rows });
			this.#waiting++;
			start = row;
		}
	}

	/** The shard whose rows are due first. */
	#firstDue(): Shard | undefined {
		let first: Shard | undefined;
		for (const shard of this.#shards) {
			this.#prepare(shard);
			if (shard.next && (!first || shard.next.due < first.next!.due)) first = shard;
		}
		return first;
	}

	/** Finds the next rows of a shard, and when they are due. */
	#prepare(shard: Shard): void {
		while (!shard.next && shard.pieces.length > 0) {
			const { chunk, time, isLast } = shard.pieces.shift()!;
			this.#waiting--;
			const isFirst = shard.due === undefined;
			shard.due ??= this.#clock();
			const pause = shard.time === undefined ? 0 : round(((time - shard.time) * this.#unit) / this.#speed);
			if (pause < 0) continue;
			const hadStart = shard.time !== undefined;
			shard.time = time;
			if (this.#end !== undefined && time >= this.#end) {
				shard.isEnded = true;
				this.#waiting -= shard.pieces.length;
				shard.pieces.length = 0;
				return;
			}
			if (isLast && (!isFirst || hadStart)) {
				shard.isLive = Number(chunk.columns[this.#sequencePosition]!.get(chunk.rows - 1)) >= shard.lastSequence;
			}
			shard.due += pause / 1000;
			shard.next = { chunk, due: shard.due };
		}
	}

	#give(shard: Shard): Chunk {
		const { chunk } = shard.next!;
		shard.next = undefined;
		return chunk;
	}

	override close(): void {
		this.#isClosed = true;
		this.#stopPause?.();
		super.close();
	}
}
