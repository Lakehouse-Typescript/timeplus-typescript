import type { ColumnVector } from "../columns/index.ts";
import type { ByteReader, ByteWriter } from "../common/bytes.ts";
import { DbError } from "../common/errors.ts";
import type { CheckpointStates } from "../processors/checkpoint.ts";
import { type Chunk, emptyChunk, TIMEOUT_WATERMARK } from "../processors/chunk.ts";
import type { Operator } from "../processors/operator.ts";
import { type Clock, steadyClock } from "./clock.ts";
import type { EmitParams } from "./emit-params.ts";
import { QueueOperator } from "./queue-operator.ts";
import { StampingRules, WatermarkStamper } from "./watermark-stamper.ts";

export interface WatermarkOptions {
	readonly emit: EmitParams;
	/** No results are given before all old rows have been read. */
	readonly skipsHistory: boolean;
	readonly clock?: Clock;
	/** Takes messages about late rows. */
	readonly report?: (message: string) => void;
}

/** What is the same for all kinds of watermarks. */
abstract class StampingOperator extends QueueOperator {
	readonly rules: StampingRules;
	readonly skipsHistory: boolean;
	readonly name: string;
	/** Position of the column with the time of events, or -1. */
	readonly #time: number;

	constructor(name: string, input: Operator, { emit, skipsHistory, clock = steadyClock, report }: WatermarkOptions) {
		super(input.header, input);
		this.name = name;
		this.rules = new StampingRules(emit, clock, report);
		this.skipsHistory = skipsHistory;
		this.#time = emit.window ? input.header.findIndex(({ name }) => name === emit.window!.timeColumn) : -1;
		if (emit.window && this.#time < 0) throw new DbError("LOGICAL_ERROR", "The event time columns not found");
	}

	protected timesOf({ columns, rows }: Chunk): ColumnVector | undefined {
		return this.#time < 0 || rows === 0 ? undefined : (columns[this.#time]!.full() as ColumnVector);
	}

	override get hasState(): boolean {
		return true;
	}

	protected abstract save(output: ByteWriter): void;

	protected abstract load(input: ByteReader): void;

	protected passCheckpoint(chunk: Chunk): void {
		chunk.context!.checkpoint!.save(this.node, 1, (output) => this.save(output));
		this.push(chunk);
	}

	override restore(states: CheckpointStates): void {
		states.load(this.node, (input) => this.load(input));
	}
}

const withoutWatermark = (chunk: Chunk): Chunk =>
	chunk.context?.watermark === undefined ? chunk : chunk.withContext({ watermark: undefined, isAhead: undefined });

/** One of several inputs side by side, such as a shard. */
interface InputTime {
	readonly stamper: WatermarkStamper;
	muted: boolean;
	/** The last chunk has to be seen together with the next one. */
	consecutive: boolean;
}

/** Leaves late rows out, and marks chunks with the time up to which all rows have come, or with the moments at which results are wanted. */
export class WatermarkOperator extends StampingOperator {
	readonly #inputs: InputTime[];

	constructor(name: string, input: Operator, options: WatermarkOptions) {
		super(name, input, options);
		const { rules } = this;
		this.#inputs = Array.from({ length: input.streams }, () => {
			return { stamper: new WatermarkStamper(rules), muted: false, consecutive: false };
		});
	}

	protected take(chunk: Chunk): void {
		const { context } = chunk;
		if (context?.checkpoint) this.passCheckpoint(chunk);
		else if (this.#inputs.length === 1) this.push(this.#stamp(this.#inputs[0]!, chunk));
		else if (chunk.rows > 0 || context?.input !== undefined) this.push(this.#stamp(this.#inputs[context?.input ?? 0]!, chunk));
		else {
			// All inputs look at the time, and one chunk is enough to say that there is nothing new.
			let isQuiet = true;
			for (const [input, time] of this.#inputs.entries()) {
				const stamped = this.#stamp(time, chunk);
				if (!stamped.context) continue;
				this.push(stamped.withContext({ input }));
				isQuiet = false;
			}
			if (isQuiet) this.push(chunk);
		}
	}

	#stamp(input: InputTime, original: Chunk): Chunk {
		const chunk = withoutWatermark(original);
		const { stamper, consecutive } = input;
		const { context } = chunk;
		input.consecutive = context?.consecutive === true;
		if (this.skipsHistory && context?.historicalStart) {
			input.muted = true;
			return chunk;
		}
		if (this.skipsHistory && context?.historicalEnd) {
			input.muted = false;
			return stamper.processUnmuted(chunk);
		}
		if (context?.avoidWatermark) return chunk;
		const times = this.timesOf(chunk);
		if (input.muted) return stamper.processMuted(chunk, times);
		return consecutive ? stamper.processConsecutive(chunk, times) : stamper.process(chunk, times);
	}

	protected save(output: ByteWriter): void {
		output.varUInt(this.#inputs.length);
		for (const { stamper } of this.#inputs) stamper.save(output);
	}

	protected load(input: ByteReader): void {
		const count = input.varUInt();
		for (let i = 0; i < count; i++) (this.#inputs[i]?.stamper ?? new WatermarkStamper(this.rules)).load(input);
	}
}

/** The groups of `PARTITION BY` in one of several inputs side by side. */
class GroupTimes {
	readonly stampers = new Map<string, WatermarkStamper>();
	readonly #rules: StampingRules;
	readonly #start: number;
	muted = false;
	/** The group of the last chunk, if that has to be seen together with the next one. */
	consecutive: string | undefined;

	constructor(rules: StampingRules) {
		this.#rules = rules;
		this.#start = rules.clock();
	}

	/** The timers of all groups begin with the query. */
	stamper(substream: string): WatermarkStamper {
		let stamper = this.stampers.get(substream);
		if (!stamper) this.stampers.set(substream, (stamper = new WatermarkStamper(this.#rules, this.#start)));
		return stamper;
	}
}

/** {@link WatermarkOperator} with a watermark for each group of `PARTITION BY`. */
export class SubstreamWatermarkOperator extends StampingOperator {
	readonly #inputs: GroupTimes[];
	readonly #isOnUpdate: boolean;

	constructor(name: string, input: Operator, options: WatermarkOptions) {
		super(name, input, options);
		this.#inputs = Array.from({ length: input.streams }, () => new GroupTimes(this.rules));
		this.#isOnUpdate = options.emit.mode === "on update";
	}

	protected take(chunk: Chunk): void {
		const { context, rows } = chunk;
		if (context?.checkpoint) this.passCheckpoint(chunk);
		else if (rows > 0 || context?.input !== undefined) this.#stamp(context?.input ?? 0, chunk);
		else for (let input = 0; input < this.#inputs.length; input++) this.#stamp(input, chunk);
	}

	/** Chunks that this operator makes itself. */
	#blank(input: number, substream: string | undefined): Chunk {
		return emptyChunk(this.header, {
			...(this.#inputs.length > 1 && { input }),
			...(substream !== undefined && { substream }),
		});
	}

	#stamp(input: number, original: Chunk): void {
		const groups = this.#inputs[input]!;
		const chunk = withoutWatermark(original);
		const { context } = chunk;
		const before = groups.consecutive;
		groups.consecutive = context?.consecutive ? context.substream : undefined;
		if (this.skipsHistory && context?.historicalStart) {
			groups.muted = true;
			this.push(chunk);
		} else if (this.skipsHistory && context?.historicalEnd) {
			groups.muted = false;
			this.push(chunk);
			for (const [substream, stamper] of groups.stampers) this.push(stamper.processUnmuted(this.#blank(input, substream)));
		} else if (chunk.rows > 0) this.#stampRows(input, chunk, before);
		else this.#passTime(input, before);
	}

	#stampRows(input: number, chunk: Chunk, before: string | undefined): void {
		const groups = this.#inputs[input]!;
		const substream = chunk.context?.substream ?? "";
		const stamper = groups.stamper(substream);
		if (chunk.context?.avoidWatermark) {
			this.push(chunk);
			return;
		}
		this.#release(input, before, substream);
		const times = this.timesOf(chunk);
		if (groups.muted) this.push(stamper.processMuted(chunk, times));
		else if (before !== undefined) this.push(stamper.processConsecutive(chunk, times));
		else this.push(stamper.process(chunk, times));
	}

	/** Lets all groups look at the time. */
	#passTime(input: number, before: string | undefined): void {
		const groups = this.#inputs[input]!;
		let isQuiet = !this.#release(input, before, undefined);
		if (!groups.muted && (this.rules.period !== undefined || this.rules.timeout !== undefined)) {
			for (const [substream, stamper] of groups.stampers) {
				const stamped = stamper.process(this.#blank(input, substream), undefined);
				const watermark = stamped.context?.watermark;
				if (watermark === undefined) continue;
				if (watermark === TIMEOUT_WATERMARK) groups.stampers.delete(substream);
				this.push(stamped);
				isQuiet = false;
			}
		}
		if (isQuiet) this.push(emptyChunk(this.header));
	}

	/**
	 * A changed row comes as one that is taken back and a new one behind it, and the result waits for the new one. If that was filtered out
	 * or belongs to another group, the group of the old one has to be told.
	 */
	#release(input: number, before: string | undefined, now: string | undefined): boolean {
		const groups = this.#inputs[input]!;
		if (groups.muted || !this.#isOnUpdate || before === undefined || before === now) return false;
		const stamped = groups.stamper(before).processConsecutive(this.#blank(input, before), undefined);
		if (stamped.context?.watermark === undefined) return false;
		this.push(stamped);
		return true;
	}

	protected save(output: ByteWriter): void {
		output.varUInt(this.#inputs.length);
		for (const { stampers } of this.#inputs) {
			output.varUInt(stampers.size);
			for (const [substream, stamper] of stampers) {
				output.string(substream);
				stamper.save(output);
			}
		}
	}

	protected load(input: ByteReader): void {
		const count = input.varUInt();
		for (let i = 0; i < count; i++) {
			const groups = this.#inputs[i] ?? new GroupTimes(this.rules);
			for (let left = input.varUInt(); left > 0; left--) groups.stamper(input.string()).load(input);
		}
	}
}
