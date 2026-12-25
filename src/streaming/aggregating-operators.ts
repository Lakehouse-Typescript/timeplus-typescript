import type { Header } from "../common/block.ts";
import type { ByteReader, ByteWriter } from "../common/bytes.ts";
import { DbError } from "../common/errors.ts";
import type { CheckpointRequest, CheckpointStates } from "../processors/checkpoint.ts";
import { Chunk, emptyChunk, MIN_WATERMARK, TIMEOUT_WATERMARK, type Watermark } from "../processors/chunk.ts";
import type { Operator } from "../processors/operator.ts";
import type { TemporaryData, UnnamedFile } from "../storage/temporary-data.ts";
import type { StreamingAggregationParams } from "./aggregation.ts";
import { AggregationLayout, GlobalState, laterOf, OwnEmitState, SessionState, WindowState } from "./aggregation-states.ts";
import type { Clock } from "./clock.ts";
import { QueueOperator } from "./queue-operator.ts";
import { SessionKeyState } from "./session-key.ts";
import { NO_WATERMARK } from "./watermark-stamper.ts";
import type { WindowOfBuckets } from "./window-times.ts";

type State = GlobalState | WindowState | OwnEmitState | SessionKeyState;

function makeState(layout: AggregationLayout, inputs: number, clock: Clock): State {
	const { grouping, emit } = layout.params;
	if (grouping === "user defined") return new OwnEmitState(layout);
	if (emit.mode === "after session close") return new SessionKeyState(layout, clock);
	if (grouping === "other") return new GlobalState(layout, inputs);
	return emit.window!.kind === "session" ? new SessionState(layout) : new WindowState(layout, inputs);
}

/** Version of the saved states. */
const VERSION = 2;

function checkVersion(version: number): void {
	if (version === VERSION) return;
	throw new DbError(
		"BAD_VERSION",
		`Failed to recover aggregation function checkpoint, incompatible version: ${version}, expected version: ${VERSION}`,
	);
}

const otherInputs = (saved: number, current: number): DbError =>
	new DbError(
		"RECOVER_CHECKPOINT_FAILED",
		`Failed to recover aggregation checkpoint. Number of data variants are not the same, checkpointed=${saved}, current=${current}`,
	);

/** Results come only if something has changed, and not at each interval. */
const waitsForRows = ({ emit }: StreamingAggregationParams): boolean => emit.mode === "periodic" || emit.mode === "on update with batch";

/** Groups that get rows from one input, or from several ones whose watermarks are brought together. */
class SharedGroups {
	readonly #layout: AggregationLayout;
	readonly #header: Header;
	readonly #state: State;
	/** The watermark of each input. */
	readonly #watermarks: Watermark[];
	/** The watermark of the last result, and the end of the last window that will not change any more. */
	#finalized = NO_WATERMARK;
	#finalizedEnd = NO_WATERMARK;
	/** The last watermark that the output knows. */
	#told = NO_WATERMARK;
	/** Which inputs have ever had rows. */
	readonly #hadRows: boolean[];

	constructor(layout: AggregationLayout, header: Header, inputs: number, clock: Clock) {
		this.#layout = layout;
		this.#header = header;
		this.#state = makeState(layout, inputs, clock);
		this.#watermarks = new Array<Watermark>(inputs).fill(NO_WATERMARK);
		this.#hadRows = new Array<boolean>(inputs).fill(false);
	}

	/** Takes a chunk of one of the inputs, and gives the results that come out. */
	take(input: number, chunk: Chunk): Chunk[] {
		const { rows, context } = chunk;
		const state = this.#state;
		const { mode } = this.#layout.params.emit;
		let watermark = context?.watermark;
		let results: Chunk[] = [];
		if (rows > 0) this.#hadRows[input] = true;
		if (state instanceof SessionKeyState || mode === "per event") {
			const found = state instanceof SessionKeyState ? state.addAll(chunk) : rows > 0 ? new Chunk(state.addEach(chunk), rows) : undefined;
			if (found) results = [found];
		} else if (rows > 0) {
			watermark = state.add(chunk, input);
			const own = state instanceof OwnEmitState ? state.results() : undefined;
			if (own) results = [own];
		}
		if (watermark !== undefined) results = this.#reach(input, watermark, results);
		if (this.#finalized > this.#told) {
			this.#told = this.#finalized;
			if (results.length === 0) results = [emptyChunk(this.#header, { watermark: this.#finalized })];
			if (state instanceof WindowState) state.removeExpired(this.#finalized);
		}
		return results;
	}

	/** The end of the input counts like a timeout, so that nothing is lost. */
	finish(): Chunk[] {
		const end = emptyChunk(this.#layout.input, { watermark: TIMEOUT_WATERMARK });
		return this.#hadRows.flatMap((hadRows, input) => (hadRows ? this.take(input, end) : []));
	}

	/** Goes on to a new watermark of an input. `results` are those that have come without it. */
	#reach(input: number, reached: Watermark, results: Chunk[]): Chunk[] {
		const watermarks = this.#watermarks;
		const isGlobal = !(this.#state instanceof WindowState);
		if (watermarks[input] === TIMEOUT_WATERMARK) watermarks[input] = this.#finalized;
		if (reached < watermarks[input]!) return results;
		let next = reached;
		if (reached > watermarks[input]!) {
			watermarks[input] = reached;
			// Windows end for all inputs together.
			if (!isGlobal) for (const other of watermarks) if (other < next) next = other;
		}
		if (results.length > 0) {
			const last = results.at(-1)!;
			return last.context?.watermark === undefined ? [...results.slice(0, -1), last.withContext({ watermark: next })] : results;
		}
		return this.#state instanceof WindowState
			? this.#closeWindows(this.#state, input, next)
			: this.#state instanceof GlobalState
				? this.#giveAll(this.#state, next)
				: results;
	}

	#giveAll(state: GlobalState, watermark: Watermark): Chunk[] {
		const { params } = this.#layout;
		const watermarks = this.#watermarks;
		const isOnUpdate = params.emit.mode === "on update";
		const isReady = isOnUpdate ? watermarks.some((own) => own !== NO_WATERMARK) : watermarks.every((own) => own !== NO_WATERMARK);
		if (!isReady) return [];
		watermarks.fill(NO_WATERMARK);
		const repeats = params.emit.repeat && !params.emitChangelog && params.emit.mode === "periodic";
		if (!isOnUpdate && !repeats && !state.hasNewRows) return [];
		this.#finalized = watermark;
		return this.#marked(state.results(), watermark);
	}

	#closeWindows(state: WindowState, input: number, watermark: Watermark): Chunk[] {
		const { params } = this.#layout;
		const { mode, repeat } = params.emit;
		const onlyClosed = mode === "after window close";
		if (onlyClosed && watermark <= this.#finalized) return [];
		const isWanted = ({ end }: WindowOfBuckets): boolean => end > this.#finalizedEnd && !(onlyClosed && end > watermark);
		// Proton first looks at the windows of the input that has brought the watermark. If none of them is due, others have to wait too.
		if (this.#watermarks.length > 1 && !state.windows(input).some(isWanted)) return [];
		if (waitsForRows(params) && !(repeat && mode === "periodic") && !state.hasNewRows) return [];
		const windows = state.windows().filter(isWanted);
		let reached = laterOf(watermark, MIN_WATERMARK);
		const results = state.results(windows);
		state.settle(windows);
		const last = windows.findLast(({ end }) => end <= reached);
		if (last) this.#finalizedEnd = last.end;
		if (reached === TIMEOUT_WATERMARK) reached = this.#finalizedEnd;
		this.#finalized = reached;
		return this.#marked(results, reached);
	}

	/** The last chunk of a result has the watermark. */
	#marked(results: Chunk[], watermark: Watermark): Chunk[] {
		if (results.length === 0) return [emptyChunk(this.#header, { watermark })];
		results.push(results.pop()!.withContext({ watermark }));
		return results;
	}

	*save(output: ByteWriter): Generator<void> {
		output.varUInt(this.#watermarks.length);
		for (const [i, watermark] of this.#watermarks.entries()) {
			output.u64(watermark);
			output.u8(this.#hadRows[i] ? 1 : 0);
		}
		for (const watermark of [this.#finalized, this.#finalizedEnd, this.#told]) output.u64(watermark);
		yield* this.#state.save(output);
	}

	load(input: ByteReader): void {
		const count = input.varUInt();
		if (count !== this.#watermarks.length) throw otherInputs(count, this.#watermarks.length);
		for (let i = 0; i < count; i++) {
			this.#watermarks[i] = input.i64();
			this.#hadRows[i] = input.u8() === 1;
		}
		[this.#finalized, this.#finalizedEnd, this.#told] = [input.i64(), input.i64(), input.i64()];
		this.#state.load(input);
	}
}

/** `GROUP BY` over a stream. */
export class StreamingAggregatingOperator extends QueueOperator {
	readonly name: string;
	/** One for all inputs, or one for each of them if no key is in two inputs. */
	readonly #parts: readonly SharedGroups[];
	/** What is sent on instead of a chunk without rows. */
	readonly #quiet: Chunk;
	/** For groups that are not in memory. */
	#files: TemporaryData | undefined;

	constructor(name: string, header: Header, input: Operator, params: StreamingAggregationParams, isApart: boolean, clock: Clock) {
		super(header, input);
		this.name = name;
		this.#quiet = emptyChunk(header);
		const { cold } = params;
		const makeTape = (bytes: number) => this.#openFile(bytes);
		const layout = new AggregationLayout(input.header, params, cold && { ...cold, now: () => Date.now(), makeTape });
		const { streams } = input;
		this.#parts = Array.from({ length: isApart ? streams : 1 }, () => new SharedGroups(layout, header, isApart ? 1 : streams, clock));
	}

	override get streams(): number {
		return this.#parts.length;
	}

	#openFile(bytes: number): UnnamedFile | undefined {
		this.#files ??= this.pace?.temporaryData?.("Aggregation");
		return this.#files?.open(bytes);
	}

	override close(): void {
		this.#files?.close();
		super.close();
	}

	async #save(checkpoint: CheckpointRequest): Promise<void> {
		const parts = this.#parts;
		await checkpoint.saveInSteps(this.node, VERSION, function* (output) {
			for (const part of parts) yield* part.save(output);
		});
		this.push(emptyChunk(this.header, { checkpoint }));
	}

	protected take(original: Chunk): void | Promise<void> {
		const chunk = original.context?.isAhead ? original.withContext({ watermark: undefined, isAhead: undefined }) : original;
		const { context, rows } = chunk;
		if (context?.checkpoint) return this.#save(context.checkpoint);
		let isQuiet = rows === 0;
		const inputs = this.input.streams;
		const only = context?.input ?? (rows > 0 || inputs === 1 ? 0 : undefined);
		for (let input = only ?? 0; input <= (only ?? inputs - 1); input++) {
			const isApart = this.#parts.length > 1;
			const results = isApart ? this.#parts[input]!.take(0, chunk) : this.#parts[0]!.take(input, chunk);
			if (results.length > 0) isQuiet = false;
			// Other inputs go on to the new watermark when the rows of this one are through.
			const mark = isApart ? { input } : inputs > 1 && context?.hasMore ? { isAhead: true } : undefined;
			for (const result of results) this.push(mark ? result.withContext(mark) : result);
		}
		if (isQuiet) this.push(this.#quiet);
	}

	protected override finish(): void {
		for (const [input, part] of this.#parts.entries()) {
			for (const result of part.finish()) this.push(this.#parts.length > 1 ? result.withContext({ input }) : result);
		}
	}

	override get hasState(): boolean {
		return true;
	}

	override restore(states: CheckpointStates): void {
		states.load(this.node, (input, version) => {
			checkVersion(version);
			for (const part of this.#parts) part.load(input);
		});
	}
}

/** The groups of one value of `PARTITION BY`. */
interface Substream {
	readonly state: GlobalState | WindowState | OwnEmitState;
	/** The watermark of the last result. */
	finalized: Watermark;
}

/** `GROUP BY` for each group of `PARTITION BY` on its own. */
export class SubstreamAggregatingOperator extends QueueOperator {
	readonly name: string;
	readonly #layout: AggregationLayout;
	readonly #clock: Clock;
	/** The groups of each input. */
	readonly #inputs: readonly Map<string, Substream>[];
	readonly #quiet: Chunk;

	constructor(name: string, header: Header, input: Operator, params: StreamingAggregationParams, clock: Clock) {
		super(header, input);
		this.name = name;
		this.#layout = new AggregationLayout(input.header, params);
		this.#clock = clock;
		this.#quiet = emptyChunk(header);
		this.#inputs = Array.from({ length: input.streams }, () => new Map());
	}

	#make(): Substream {
		return { state: makeState(this.#layout, 1, this.#clock) as Substream["state"], finalized: NO_WATERMARK };
	}

	async #saveAll(checkpoint: CheckpointRequest): Promise<void> {
		await checkpoint.saveInSteps(this.node, VERSION, (output) => this.#save(output));
		this.push(emptyChunk(this.header, { checkpoint }));
	}

	protected take(chunk: Chunk): void | Promise<void> {
		const { context, rows } = chunk;
		if (!context && rows === 0) {
			this.push(this.#quiet);
			return;
		}
		if (context?.checkpoint) return this.#saveAll(context.checkpoint);
		const substream = context?.substream ?? "";
		const groups = this.#inputs[context?.input ?? 0]!;
		let own = groups.get(substream);
		if (!own) groups.set(substream, (own = this.#make()));
		const mark = { substream, ...(context?.input !== undefined && { input: context.input }) };
		const watermark = rows > 0 ? own.state.add(chunk) : context?.watermark;
		if (own.state instanceof OwnEmitState) {
			const results = rows > 0 ? own.state.results() : undefined;
			if (results) this.push(results.withContext(mark));
			return;
		}
		if (watermark === undefined) return;
		const results =
			own.state instanceof WindowState ? this.#closeWindows(own, own.state, watermark) : this.#giveAll(own, own.state, watermark);
		if (results) {
			const last = results.pop() ?? this.#quiet;
			for (const result of results) this.push(result.withContext(mark));
			this.push(last.withContext({ ...mark, watermark: own.finalized }));
		} else this.push(own.finalized === NO_WATERMARK ? this.#quiet : this.#quiet.withContext({ ...mark, watermark: own.finalized }));
		if (!(own.state instanceof WindowState)) return;
		own.state.removeExpired(own.finalized);
		if (own.state.windows().length === 0) groups.delete(substream);
	}

	#giveAll(own: Substream, state: GlobalState, watermark: Watermark): Chunk[] | undefined {
		own.finalized = watermark;
		return state.hasNewRows ? state.results() : undefined;
	}

	#closeWindows(own: Substream, state: WindowState, watermark: Watermark): Chunk[] | undefined {
		const { params } = this.#layout;
		if ((waitsForRows(params) && !state.hasNewRows) || state.isEmpty) return undefined;
		const before = state.lastClosed(own.finalized)?.end;
		const windows = state.windows();
		const isWanted = ({ end }: WindowOfBuckets): boolean =>
			(before === undefined || end > before) && !(params.emit.mode === "after window close" && end > watermark);
		const results = state.results(windows.filter(isWanted), true);
		state.settle(windows);
		own.finalized = watermark === TIMEOUT_WATERMARK && windows.length > 0 ? windows.at(-1)!.end : watermark;
		return results;
	}

	override get hasState(): boolean {
		return true;
	}

	*#save(output: ByteWriter): Generator<void> {
		output.varUInt(this.#inputs.length);
		for (const groups of this.#inputs) {
			output.varUInt(groups.size);
			for (const [substream, { state, finalized }] of groups) {
				output.string(substream);
				output.u64(finalized);
				yield* state.save(output);
			}
		}
	}

	override restore(states: CheckpointStates): void {
		states.load(this.node, (input, version) => {
			checkVersion(version);
			const count = input.varUInt();
			if (count !== this.#inputs.length) throw otherInputs(count, this.#inputs.length);
			for (const groups of this.#inputs) {
				for (let left = input.varUInt(); left > 0; left--) {
					const own = this.#make();
					groups.set(input.string(), own);
					own.finalized = input.i64();
					own.state.load(input);
				}
			}
		});
	}
}
