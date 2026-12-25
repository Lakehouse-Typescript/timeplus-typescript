import type { Header } from "../../common/block.ts";
import type { ByteReader, ByteWriter } from "../../common/bytes.ts";
import { DbError } from "../../common/errors.ts";
import type { CheckpointRequest, CheckpointStates, SavingSteps } from "../../processors/checkpoint.ts";
import { Chunk, emptyChunk, type Watermark } from "../../processors/chunk.ts";
import { GeneratorOperator, type Next, Operator } from "../../processors/operator.ts";
import type { DataType } from "../../types/index.ts";
import type { Clock } from "../clock.ts";
import { type ConcurrentHashJoin, type JoinResult, type StreamingHashJoin, scaleOf } from "./hash-join.ts";
import { orderValues } from "./order-values.ts";
import { loadRows, saveRows } from "./row-store.ts";

type HashJoin = StreamingHashJoin | ConcurrentHashJoin;

/** The version of saved states. Since 2 rows need not be in memory. */
const VERSION = 2;

/** An input that is asked for its next chunk while the other one is too. */
class PulledInput {
	readonly source: Operator;
	/** Settled when the chunk that was asked for is there. Never fails. */
	pending: Promise<void> | undefined;
	#failure: { readonly error: unknown } | undefined;
	#chunk: Chunk | undefined;
	hasEnded = false;
	/** The last watermark of each of the streams that the input consists of. */
	readonly #watermarks: (Watermark | undefined)[];
	#watermark: Watermark | undefined;

	constructor(source: Operator) {
		this.source = source;
		this.#watermarks = new Array(source.streams).fill(undefined);
	}

	/** Takes the next chunk, or asks for it if it is not there yet. */
	take(): Chunk | undefined {
		if (this.#failure) throw this.#failure.error;
		if (!this.pending && !this.hasEnded && !this.#chunk) this.#ask();
		const chunk = this.#chunk;
		this.#chunk = undefined;
		return chunk;
	}

	#ask(): void {
		const next = this.source.next();
		if (!(next instanceof Promise)) {
			this.#receive(next);
			return;
		}
		this.pending = next.then(
			(chunk) => {
				this.pending = undefined;
				this.#receive(chunk);
			},
			(error) => {
				this.pending = undefined;
				this.#failure = { error };
			},
		);
	}

	#receive(chunk: Chunk | undefined): void {
		this.#chunk = chunk;
		if (!chunk) this.hasEnded = true;
	}

	/** The time up to which all rows of all streams of the input have come, if a chunk has moved it on. */
	watermarkOf({ context }: Chunk): Watermark | undefined {
		if (context?.watermark === undefined) return undefined;
		const each = this.#watermarks;
		if (each.length === 1) return context.watermark;
		if (context.input === undefined) each.fill(context.watermark);
		else each[context.input] = context.watermark;
		let least: Watermark | undefined = context.watermark;
		for (const watermark of each) {
			if (watermark === undefined) return undefined;
			if (watermark < least) least = watermark;
		}
		if (this.#watermark !== undefined && least <= this.#watermark) return undefined;
		this.#watermark = least;
		return least;
	}
}

/** What both ways to join streams have in common. */
abstract class JoiningOperator extends Operator {
	readonly name: string;
	protected readonly join: HashJoin;
	protected readonly left: PulledInput;
	protected readonly right: PulledInput;
	protected ready: Chunk[] = [];
	/** Ends when the state is written, if that is going on. */
	protected saving: Promise<void> | undefined;
	#ended = false;

	constructor(name: string, header: Header, left: Operator, right: Operator, join: HashJoin) {
		super(header, [left, right]);
		this.name = name;
		this.join = join;
		join.files.owner = this;
		this.left = new PulledInput(left);
		this.right = new PulledInput(right);
	}

	override close(): void {
		this.join.close();
		super.close();
	}

	override get streams(): number {
		return 1;
	}

	/** Does what can be done with the chunks that are there. Returns false if there is nothing to do. */
	protected abstract round(): boolean;

	/** Nothing may change while the state is written. Then the request goes on. */
	protected save(checkpoint: CheckpointRequest, write: (output: ByteWriter) => SavingSteps): void {
		this.saving = checkpoint.saveInSteps(this.node, VERSION, write).then(() => {
			this.saving = undefined;
			this.ready.push(emptyChunk(this.header, { checkpoint }));
		});
	}

	protected stop(): void {
		this.#ended = true;
	}

	next(): Next {
		for (;;) {
			const chunk = this.ready.shift();
			if (chunk || this.#ended) return chunk;
			if (this.pace?.due()) return this.#later(this.pace.rest());
			const isIdle = !this.round();
			if (this.saving) return this.#later(this.saving);
			if (isIdle) return this.#later(this.#arrival());
		}
	}

	async #later(first: Promise<void>): Promise<Chunk | undefined> {
		await first;
		for (;;) {
			const isIdle = !this.round();
			if (this.saving) await this.saving;
			const chunk = this.ready.shift();
			if (chunk || this.#ended) return chunk;
			if (isIdle) await this.#arrival();
			else if (this.pace?.due()) await this.pace.rest();
		}
	}

	#arrival(): Promise<void> {
		return Promise.race([this.left.pending, this.right.pending].filter((promise) => promise !== undefined));
	}

	protected push({ retracted, joined }: JoinResult): void {
		if (retracted) this.ready.push(new Chunk(retracted.columns, retracted.rows, { consecutive: true, avoidWatermark: true }));
		for (const { columns, rows } of joined) this.ready.push(new Chunk(columns, rows));
	}

	override totals(): undefined {
		return undefined;
	}

	override extremes(): undefined {
		return undefined;
	}

	override get hasState(): boolean {
		return true;
	}
}

/** Joins the rows of two streams in the order in which they come. */
export class StreamingJoinOperator extends JoiningOperator {
	/** What each input has given and was not joined yet. */
	readonly #chunks: (Chunk | undefined)[] = [undefined, undefined];
	/** The input whose next chunk belongs to its last one, so that nothing may come in between. */
	#partner: number | undefined;
	/** The left side waits until the old rows of the right one are there. */
	#waitsForHistory: boolean;
	#hasBegun = false;
	#openHistories = 0;
	#watermark: Watermark | undefined;

	constructor(name: string, header: Header, left: Operator, right: Operator, join: HashJoin) {
		super(name, header, left, right, join);
		this.#waitsForHistory = !join.isBidirectional;
	}

	protected round(): boolean {
		const chunks = this.#chunks;
		let hasWork = false;
		let hasEnded = false;
		for (const [i, input] of [this.left, this.right].entries()) {
			if (i === 0 && this.#waitsForHistory) continue;
			if (chunks[i]) {
				if (!chunks[i]!.context?.checkpoint && (this.#partner === undefined || this.#partner === i)) hasWork = true;
				continue;
			}
			chunks[i] = input.take();
			if (chunks[i]) {
				if (i === 1 && this.#waitsForHistory) this.#followHistory(chunks[i]!);
				hasWork = true;
			} else if (input.hasEnded) hasEnded = true;
		}
		if (hasWork) this.#work();
		if (hasEnded) this.stop();
		return hasWork || hasEnded;
	}

	#followHistory({ context }: Chunk): void {
		if (context?.historicalStart) this.#openHistories++;
		else if (context?.historicalEnd && this.#hasBegun) this.#openHistories--;
		this.#hasBegun = true;
		if (this.#openHistories === 0) this.#waitsForHistory = false;
	}

	#work(): void {
		const taken: (Chunk | undefined)[] = [undefined, undefined];
		let watermark: Watermark | undefined;
		for (const [i, chunk] of this.#chunks.entries()) {
			if (!chunk) continue;
			if (this.#partner !== undefined) {
				if (this.#partner !== i) continue;
				this.#partner = undefined;
			} else if (chunk.context?.consecutive) this.#partner = i;
			if (chunk.context?.checkpoint) continue;
			const own = (i === 0 ? this.left : this.right).watermarkOf(chunk);
			if (own !== undefined && (watermark === undefined || own < watermark)) watermark = own;
			taken[i] = chunk;
			this.#chunks[i] = undefined;
		}
		const requests = this.#chunks.map((chunk) => chunk?.context?.checkpoint);
		if (requests[0] && requests[1]) {
			this.#chunks.fill(undefined);
			this.save(requests[0], (output) => this.#save(output));
			return;
		}
		this.#joinAll(taken);
		if (this.ready.length === 0 && this.#partner === undefined) this.ready.push(emptyChunk(this.header));
		if (watermark === undefined || this.ready.length === 0) return;
		if (this.#watermark !== undefined && watermark <= this.#watermark) return;
		this.#watermark = watermark;
		this.ready.push(this.ready.pop()!.withContext({ watermark }));
	}

	#joinAll([left, right]: readonly (Chunk | undefined)[]): void {
		const { join } = this;
		if (join.isBidirectional) {
			if (left && left.rows > 0) this.push(join.take(true, left.columns, left.rows));
			if (right && right.rows > 0) this.push(join.take(false, right.columns, right.rows));
			return;
		}
		if (right && right.rows > 0) join.insertRight(right.columns, right.rows);
		if (left && left.rows > 0) this.push(join.joinLeft(left.columns, left.rows));
	}

	*#save(output: ByteWriter): SavingSteps {
		output.string(this.#watermark === undefined ? "" : String(this.#watermark));
		yield* this.join.save(output);
	}

	override restore(states: CheckpointStates): void {
		states.load(this.node, (input, version) => {
			const watermark = input.string();
			this.#watermark = watermark === "" ? undefined : BigInt(watermark);
			this.join.load(input, version);
		});
	}
}

export interface Alignment {
	/** Milliseconds by which rows of the left side wait for those of the right one. */
	readonly lag: number;
	/** The times that count, if it is not that of arrival. */
	readonly left?: string | undefined;
	readonly right?: string | undefined;
	/** An input without rows for so long, in milliseconds, is not waited for. */
	readonly quietAfter: number;
}

/** An input of a join that waits for the other one. */
class AlignedInput {
	readonly input: PulledInput;
	/** Position of the time in the rows, or -1 for the time of arrival. */
	readonly #time: number;
	readonly #clock: Clock;
	/** The table of the join finds the right rows for any time, so that nothing has to wait. */
	readonly waits: boolean;
	chunks: Chunk[] = [];
	/** The latest time. */
	latest = Number.NEGATIVE_INFINITY;
	#lastRows: number;
	checkpoint: CheckpointRequest | undefined;
	#wantsPartner = false;

	constructor(input: PulledInput, time: number, waits: boolean, clock: Clock) {
		this.input = input;
		this.#time = time;
		this.waits = waits;
		this.#clock = clock;
		this.#lastRows = clock();
	}

	/** There are chunks, and not only one that belongs to the next. */
	get isFull(): boolean {
		return this.chunks.length > (this.#wantsPartner ? 1 : 0);
	}

	isQuiet(after: number): boolean {
		return this.input.hasEnded || this.#clock() - this.#lastRows >= after;
	}

	add(chunk: Chunk): void {
		this.checkpoint = chunk.context?.checkpoint;
		this.#wantsPartner = chunk.context?.consecutive === true;
		if (chunk.rows === 0) return;
		this.chunks.push(chunk);
		this.#lastRows = this.#clock();
		if (this.#wantsPartner) return;
		if (this.#time < 0) {
			this.latest = Date.now();
			return;
		}
		const values = orderValues(chunk.columns[this.#time]!.full());
		for (let row = 0; row < values.length; row++) if (Number(values[row]) > this.latest) this.latest = Number(values[row]);
	}

	/** Hands out all chunks that can be joined. */
	take(): Chunk[] {
		const chunks = this.chunks;
		this.chunks = [];
		return chunks;
	}

	save(output: ByteWriter): void {
		output.string(String(this.latest));
		output.varUInt(this.chunks.length);
		for (const { columns, rows } of this.chunks) saveRows(output, this.input.source.header, columns, rows);
	}

	load(input: ByteReader): void {
		this.latest = Number(input.string());
		this.chunks = Array.from({ length: input.varUInt() }, () => {
			const { columns, rows } = loadRows(input, this.input.source.header);
			return new Chunk(columns, rows);
		});
	}
}

/** Throws if the times that two streams are aligned by do not fit together. */
export function checkAlignment(left: Header, right: Header, { left: leftName, right: rightName }: Alignment): void {
	if (leftName === undefined || rightName === undefined) return;
	const leftType = left.find(({ name }) => name === leftName)!.type;
	const rightType = right.find(({ name }) => name === rightName)!.type;
	if (leftType.equals(rightType) && (leftType.id === "datetime" || leftType.id === "datetime64")) return;
	throw new DbError(
		"UNSUPPORTED",
		"The join alignement key type must be consistent datetime or datetime64, but got " +
			`left=${leftName}(${leftType.name}) right=${rightName}(${rightType.name})`,
	);
}

/** Milliseconds in ticks of a time column. */
function ticksOf(milliseconds: number, type: DataType): number {
	return Math.trunc(milliseconds * 10 ** (scaleOf(type) - 3));
}

/** Joins the rows of two streams in the order of their times: rows of the left side wait until the right one has come far enough. */
export class AligningJoinOperator extends JoiningOperator {
	readonly #left: AlignedInput;
	readonly #right: AlignedInput;
	readonly #lag: number;
	readonly #quietAfter: number;

	constructor(name: string, header: Header, left: Operator, right: Operator, join: HashJoin, alignment: Alignment, clock: Clock) {
		super(name, header, left, right, join);
		checkAlignment(left.header, right.header, alignment);
		const { lag, quietAfter } = alignment;
		const leftTime = left.header.findIndex(({ name: own }) => own === alignment.left);
		const rightTime = right.header.findIndex(({ name: own }) => own === alignment.right);
		this.#lag = leftTime < 0 ? lag : ticksOf(lag, left.header[leftTime]!.type);
		this.#quietAfter = quietAfter > 0 ? quietAfter : Math.max(Math.trunc(Math.abs(lag) / 2), 500);
		this.#left = new AlignedInput(this.left, leftTime, !join.isRange, clock);
		this.#right = new AlignedInput(this.right, rightTime, !join.isRange && !join.keepsVersions, clock);
	}

	protected round(): boolean {
		const [left, right] = [this.#left, this.#right];
		let hasPulled = false;
		for (const [side, other] of [
			[right, left],
			[left, right],
		] as const) {
			if (side.checkpoint || (side.isFull && !other.checkpoint)) continue;
			const chunk = side.input.take();
			if (!chunk) continue;
			side.add(chunk);
			hasPulled = true;
		}
		const hasJoined = this.#work();
		if (hasPulled && this.ready.length === 0 && !this.saving) this.ready.push(emptyChunk(this.header));
		if (hasPulled || hasJoined) return true;
		if (!left.input.hasEnded && !right.input.hasEnded) return false;
		this.stop();
		return true;
	}

	#work(): boolean {
		const { join } = this;
		const [left, right] = [this.#left, this.#right];
		const isLeftQuiet = left.isQuiet(this.#quietAfter);
		const isRightQuiet = right.isQuiet(this.#quietAfter);
		// Before the first row of the left side a negative lag means that nothing has to wait for it, as in Proton.
		const wanted = this.#lag < 0 && left.latest === Number.NEGATIVE_INFINITY ? Number.POSITIVE_INFINITY : left.latest + this.#lag;
		let hasJoined = false;
		if (right.isFull && (!right.waits || right.latest <= wanted || isLeftQuiet)) {
			for (const { columns, rows } of right.take()) {
				if (join.isBidirectional) this.push(join.take(false, columns, rows));
				else join.insertRight(columns, rows);
			}
			hasJoined = true;
		}
		// If only rows of the left side give results, they wait for the right side for as long as others come.
		const isPatient = !join.isBidirectional && !isLeftQuiet;
		if (left.isFull && (!left.waits || left.latest + this.#lag < right.latest || (isRightQuiet && !isPatient))) {
			for (const { columns, rows } of left.take())
				this.push(join.isBidirectional ? join.take(true, columns, rows) : join.joinLeft(columns, rows));
			hasJoined = true;
		}
		const { checkpoint } = left;
		if (checkpoint && right.checkpoint) {
			this.save(checkpoint, (output) => this.#save(output));
			left.checkpoint = undefined;
			right.checkpoint = undefined;
		}
		return hasJoined;
	}

	*#save(output: ByteWriter): SavingSteps {
		this.#left.save(output);
		this.#right.save(output);
		yield* this.join.save(output);
	}

	override restore(states: CheckpointStates): void {
		states.load(this.node, (input, version) => {
			this.#left.load(input);
			this.#right.load(input);
			this.join.load(input, version);
		});
	}
}

/** Joins a stream with a table, whose rows are read first. The other way to do that keeps rows with the same key in another order. */
export class EnrichingJoinOperator extends GeneratorOperator {
	/** The part that is at work now. */
	override name = "FillingRightJoinSide(Hybrid)";
	readonly #join: StreamingHashJoin;

	constructor(header: Header, left: Operator, right: Operator, join: StreamingHashJoin) {
		super(header, [left, right]);
		this.#join = join;
		join.files.owner = this;
	}

	override close(): void {
		this.#join.close();
		super.close();
	}

	protected async *run(): AsyncGenerator<Chunk, void> {
		const [left, right] = this.inputs;
		const join = this.#join;
		for await (const { columns, rows } of this.chunks(right!)) {
			if (rows > 0) join.insertRight(columns, rows);
		}
		this.name = "JoiningTransform";
		for await (const { columns, rows, context } of this.chunks(left!)) {
			const joined = rows > 0 ? join.joinLeft(columns, rows).joined.filter((part) => part.rows > 0) : [];
			const last = joined.pop();
			for (const part of joined) yield new Chunk(part.columns, part.rows);
			// The watermark and the like are about all rows, so the last ones carry them.
			yield last ? new Chunk(last.columns, last.rows, context) : emptyChunk(this.header, context);
		}
	}
}
