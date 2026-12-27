import type { Header } from "../common/block.ts";
import { DbError, toDbError } from "../common/errors.ts";
import { whenReady } from "../functions/not-ready.ts";
import type { QueryContext } from "../interpreter/context.ts";
import { now } from "../interpreter/context.ts";
import type { Files } from "../storage/files.ts";
import type { TemporaryData, TemporaryPurpose } from "../storage/temporary-data.ts";
import type { CheckpointRequest, CheckpointStates } from "./checkpoint.ts";
import type { Chunk } from "./chunk.ts";
import type { SizeLimits } from "./descriptions.ts";
import { checkSize, SpeedLimits, sizeLimits } from "./limits.ts";
import { MemoryLimit } from "./memory.ts";
import type { Next, Operator, Pace } from "./operator.ts";
import { LimitTransform } from "./operators/limit.ts";
import { SortingTransform } from "./operators/sorting.ts";
import { StreamingUnion } from "./operators/streaming-union.ts";
import { countPipeline, type PipelineCounts, setPipelineCounts } from "./pipeline-counts.ts";
import { buildPlan, type PlanStep } from "./plan.ts";
import { type SharedMemory, sharedMemories } from "./shared-memory.ts";
import { StreamingSource, streamingSourcesOf } from "./streaming-source.ts";
import { isTurnOver, nextTurn, turnsSoFar } from "./turns.ts";

export { nextTurn } from "./turns.ts";

/** Waits for some milliseconds, or until the query is cancelled. */
function waitFor(milliseconds: number, signal: AbortSignal): Promise<void> {
	return new Promise((resolve) => {
		const end = () => {
			clearTimeout(timer);
			signal.removeEventListener("abort", end);
			resolve();
		};
		const timer = setTimeout(end, milliseconds);
		signal.addEventListener("abort", end);
	});
}

/** Errors that have nothing to do with the operator in which they came up. */
const fromElsewhere = new WeakSet<DbError>();

/** Gives the thread away in time and watches over the limits of one query. */
class QueryPace implements Pace {
	readonly #context: QueryContext;
	readonly #speed: SpeedLimits;
	readonly #limits;
	readonly #leafLimits;
	readonly #quota;
	/** Seconds to wait before the query goes on, to keep to `max_execution_speed`. */
	#wait = 0;
	/** The last turn of the query. */
	#turn = -1;
	readonly limitsMemory: boolean;
	readonly sharedMemories: readonly SharedMemory[];
	adopt?: (operator: Operator) => void;

	constructor(context: QueryContext) {
		const { settings } = context;
		this.sharedMemories = sharedMemories(context);
		this.limitsMemory = settings.number("max_memory_usage") > 0 || this.sharedMemories.length > 0;
		this.#context = context;
		this.#quota = context.root.quota;
		this.#speed = new SpeedLimits(settings);
		this.#limits = sizeLimits(settings, "max_rows_to_read", "max_bytes_to_read", "read_overflow_mode");
		this.#leafLimits = sizeLimits(settings, "max_rows_to_read_leaf", "max_bytes_to_read_leaf", "read_overflow_mode_leaf");
	}

	temporaryData(purpose: TemporaryPurpose): TemporaryData | undefined {
		const { root } = this.#context;
		return root.engine.temporary?.for(root, purpose);
	}

	get stateFiles(): Files | undefined {
		return this.#context.engine.stateFiles;
	}

	get #elapsed(): number {
		return Number(now() - this.#context.queryStart) / 1e9;
	}

	due(): boolean {
		this.#context.checkCancelled();
		const { restTime, unsettled } = this.#context.root;
		return this.#wait > 0 || restTime > 0 || unsettled.length > 0 || isTurnOver();
	}

	/** Returns false if the time of the query is over. */
	hasTime(): boolean {
		try {
			return this.#speed.checkTime(this.#elapsed);
		} catch (error) {
			fromElsewhere.add(error as DbError);
			throw error;
		}
	}

	async rest(): Promise<void> {
		// Time can also pass without reading.
		this.hasTime();
		const { root } = this.#context;
		const wait = this.#wait * 1000 + root.restTime;
		if (wait > 0) {
			this.#wait = 0;
			root.restTime = 0;
			await waitFor(wait, this.#context.abort.signal);
		} else if (root.unsettled.length > 0) await Promise.all(root.unsettled.splice(0));
		else await nextTurn(this.#turn !== turnsSoFar());
		this.#turn = turnsSoFar();
		this.#context.checkCancelled();
	}

	/** Must be asked before a source is read. Returns false if there was enough reading. */
	mayRead(): boolean {
		this.#context.engine.memoryLimits?.checkHeap?.();
		this.#context.checkCancelled();
		if (!this.#speed.checkTime(this.#elapsed)) return false;
		const { readRows, readBytes, totalRowsToRead } = this.#context.progress;
		for (const [limits, what] of [
			[this.#limits, "rows or bytes to read"],
			[this.#leafLimits, "rows or bytes to read on leaf node"],
		] as const) {
			const rows = limits.overflow === "throw" ? Math.max(readRows, totalRowsToRead) : readRows;
			if (checkSize(limits, rows, readBytes, what, "TOO_MANY_ROWS", "TOO_MANY_BYTES")) continue;
			this.#context.counters.add("OverflowBreak");
			return false;
		}
		this.#wait = this.#speed.checkSpeed(readRows, readBytes, totalRowsToRead, this.#elapsed);
		return true;
	}

	/** Counts rows that a source has given. */
	count({ rows, byteSize }: Chunk): void {
		this.#context.progress.readRows += rows;
		this.#context.progress.readBytes += byteSize;
		this.#quota?.use("read_rows", rows);
		this.#quota?.use("read_bytes", byteSize);
	}
}

/** Errors that say nothing about where they come from. */
const plainErrors = new Set(["TOO_MANY_ROWS_OR_BYTES", "QUOTA_EXCEEDED", "QUERY_WAS_CANCELLED", "QUERY_WAS_CANCELLED_BY_CLIENT"]);

/** Adds the name of the operator to errors that come out of it, and lets sources count their rows. */
function prepare(
	operator: Operator,
	pace: QueryPace,
	memory: MemoryLimit | undefined,
	blamed: WeakSet<object>,
	fail: (operator: Operator) => void,
): void {
	const next = operator.next.bind(operator);
	const isSource = operator.inputs.length === 0;
	const blame = (thrown: unknown, culprit = operator): never => {
		const error = toDbError(thrown);
		if (!blamed.has(error)) {
			blamed.add(error);
			fail(culprit);
			const isPlain = plainErrors.has(error.codeName) || fromElsewhere.has(error);
			if (culprit.isNamedInErrors && !isPlain) error.addMessage(`While executing ${culprit.name}`);
		}
		throw error;
	};
	const { given } = operator;
	let askedAt = 0;
	const counted = (chunk: Chunk | undefined): Chunk | undefined => {
		given.time += performance.now() - askedAt;
		if (chunk && chunk.rows > 0) {
			given.rows += chunk.rows;
			given.bytes += chunk.byteSize;
		}
		const tooMuch = chunk && memory?.check(operator, chunk);
		if (tooMuch) blame(tooMuch.error, tooMuch.operator);
		if (chunk && isSource && !operator.countsItself) pace.count(chunk);
		if (chunk && isSource) stopped = !pace.mayRead();
		return chunk;
	};
	let stopped = false;
	operator.pace = pace;
	operator.next = (): Next => {
		if (stopped) return undefined;
		askedAt = performance.now();
		try {
			// If the time is over now, it was not the source that took it.
			if (isSource && !pace.hasTime()) {
				stopped = true;
				return undefined;
			}
			const chunk = next();
			if (chunk instanceof Promise) return chunk.then(counted).catch((error) => blame(error));
			return counted(chunk);
		} catch (error) {
			return blame(error);
		}
	};
}

/** Numbers operators from the leaves to the end of the query, each once. */
function collect(operator: Operator, all: Operator[]): Operator[] {
	if (all.includes(operator)) return all;
	for (const input of operator.inputs) collect(input, all);
	if (!all.includes(operator)) all.push(operator);
	return all;
}

/** Takes part in a query that does not end. The query waits for what the functions do. */
export interface RunFollower {
	/** All rows before a checkpoint have been taken from the query. */
	checkpoint?(request: CheckpointRequest): void | Promise<void>;
	/** There was nothing new for a moment. */
	idle?(): void | Promise<void>;
	/** The query has reached its LIMIT, and all rows have been taken from it. */
	complete?(): void | Promise<void>;
	/** The query has ended. */
	end?(): void;
}

/** A running query. Whoever starts one has to read it to the end or to call {@link close}. */
export class PlanRun implements AsyncIterable<Chunk> {
	readonly header: Header;
	readonly #root: Operator;
	readonly #operators: readonly Operator[];
	readonly #pace: QueryPace;
	readonly #memory: MemoryLimit | undefined;
	readonly #counters: QueryContext["counters"];
	/** Called when there is nothing more to come, or nobody wants it. It may be called more than once. */
	onEnd: ((error?: unknown) => void) | undefined;
	/** Limits of the settings `max_result_rows` and so on. */
	readonly #limits: SizeLimits | undefined;
	/** Counts the result for the quota of the user. */
	readonly #quota: QueryContext["quota"];
	/** Counts the result for the log of queries. */
	readonly #progress: QueryContext["progress"] | undefined;
	#countedTime = now();
	#rows = 0;
	#bytes = 0;
	#isFull = false;
	#isComplete = false;
	#open = true;
	readonly #followers: RunFollower[] = [];
	/** The operator that the error came from. */
	#failed: Operator | undefined;
	/** Totals and extremes are worked out with the last chunk, since functions in them may have to wait. */
	#last: { readonly totals: Chunk | undefined; readonly extremes: Chunk | undefined } | undefined;

	/** With `limitResult` the limits for the result of a whole query count. */
	constructor(step: PlanStep, context: QueryContext, limitResult = false) {
		if (limitResult) {
			setPipelineCounts(context, () => this.counts);
			this.#limits = sizeLimits(context.settings, "max_result_rows", "max_result_bytes", "result_overflow_mode");
			this.#quota = context.root.quota;
			if (context.root.record) this.#progress = context.root.progress;
		}
		this.#counters = context.counters;
		this.#root = buildPlan(step, context);
		this.header = this.#root.header;
		this.#operators = collect(this.#root, []);
		if (this.#operators.some((operator) => operator instanceof StreamingSource)) context.root.isEndless = true;
		this.#pace = new QueryPace(context);
		const blamed = new WeakSet<object>();
		const fail = (operator: Operator): void => {
			this.#failed ??= operator;
		};
		const { limitsMemory, sharedMemories } = this.#pace;
		this.#memory = limitsMemory ? new MemoryLimit(context, this.#operators, !context.engine.temporary, sharedMemories) : undefined;
		for (const operator of this.#operators) prepare(operator, this.#pace, this.#memory, blamed, fail);
		this.#pace.adopt = (operator) => prepare(operator, this.#pace, this.#memory, blamed, fail);
		// Only these get a number, so that a query keeps its states when other parts of it change.
		for (const [i, operator] of this.#stateful.entries()) operator.node = i;
	}

	/** What the operators have done so far. */
	get counts(): PipelineCounts {
		return countPipeline(this.#operators, this.#open);
	}

	get #stateful(): readonly Operator[] {
		return this.#operators.filter(({ hasState }) => hasState);
	}

	/** Names of the operators that have a state, in the order of their numbers. */
	get statefulNames(): readonly string[] {
		return this.#stateful.map(({ name }) => name);
	}

	/** What the query reads that does not end. */
	get sources(): readonly StreamingSource[] {
		return streamingSourcesOf(this.#root);
	}

	/** The sources that the last rows came from before the query has failed. */
	get blamedSources(): readonly StreamingSource[] {
		const find = (operator: Operator): readonly StreamingSource[] => {
			if (operator instanceof StreamingSource) return [operator];
			const inputs = operator instanceof StreamingUnion && operator.last ? [operator.last] : operator.inputs;
			return inputs.flatMap(find);
		};
		return find(this.#failed ?? this.#root);
	}

	/** The query has failed with rows that a source had given, or with records that it could not read if it knows which ones. */
	get hasFailedWithRows(): boolean {
		if (this.#failed instanceof StreamingSource && !this.#failed.namesBadRecords) return false;
		return this.blamedSources.some(({ facts }) => facts.processed.start > 0);
	}

	/**
	 * For a query without states that has failed: the record that each source has to go on with, so that the rows of all others are
	 * neither lost nor given twice. The failed ones are read again, or left out with `skips`. Undefined if there is no such point.
	 */
	restartPoints(skips: boolean): readonly number[] | undefined {
		if (this.#stateful.length > this.sources.length || this.#operators.some(({ isInHistory }) => isInHistory)) return undefined;
		const again = new Set(this.#operators.flatMap((one) => (one instanceof StreamingUnion ? one.waiting.flatMap(streamingSourcesOf) : [])));
		if (!skips) for (const source of this.blamedSources) again.add(source);
		return this.sources.map((source) => {
			const { start } = source.facts.processed;
			return again.has(source) && start >= 0 ? start : source.position + 1;
		});
	}

	/** Goes on with the states of an earlier run. Must be called before the first call of {@link next}. */
	restore(states: CheckpointStates): void {
		for (const operator of this.#operators) operator.skipHistory();
		for (const operator of this.#stateful) operator.restore(states);
	}

	/** Goes on with the records that {@link restartPoints} of an earlier run has given. */
	restartAt(points: readonly number[]): void {
		for (const operator of this.#operators) operator.skipHistory();
		for (const [i, source] of this.sources.entries()) source.restartAt(points[i]!);
	}

	/** Lets the sources take their places. */
	async open(): Promise<void> {
		await Promise.all(this.sources.map((source) => source.open()));
	}

	/** Gives no rows at all, since an earlier run has given all of them. */
	leaveOutAll(): void {
		this.#isFull = true;
		this.#isComplete = true;
	}

	/** Whether the query has ended because a LIMIT is reached, so that it would give nothing more in another run. */
	get isComplete(): boolean {
		return this.#isComplete;
	}

	async #complete(): Promise<void> {
		this.#isComplete = this.#operators.some((one) => one instanceof LimitTransform && one.isFull && streamingSourcesOf(one).length > 0);
		if (this.#isComplete) for (const follower of this.#followers) await follower.complete?.();
	}

	follow(follower: RunFollower): void {
		this.#followers.push(follower);
	}

	async #tell(chunk: Chunk): Promise<void> {
		const request = chunk.context?.checkpoint;
		for (const follower of this.#followers) await (request ? follower.checkpoint?.(request) : follower.idle?.());
	}

	#end(error?: unknown): void {
		this.#memory?.release();
		this.onEnd?.(error);
		for (const follower of this.#followers.splice(0)) follower.end?.();
	}

	/** The next chunk that has rows, or a context to tell of. */
	async next(): Promise<Chunk | undefined> {
		if (!this.#open) throw new DbError("LOGICAL_ERROR", "The query has ended");
		try {
			for (;;) {
				if (this.#isFull) {
					this.#end();
					return undefined;
				}
				if (this.#pace.due()) await this.#pace.rest();
				const next = this.#root.next();
				const chunk = next instanceof Promise ? await next : next;
				if (!this.#open) return undefined;
				if (chunk && this.#limits) this.#count(chunk, this.#limits);
				if (!chunk) {
					this.#last = await whenReady(() => this.#finish());
					if (this.#followers.length > 0) await this.#complete();
					this.#end();
				}
				if (chunk?.rows === 0 && this.#followers.length > 0) await this.#tell(chunk);
				if (!chunk || chunk.rows > 0 || (chunk.context && !chunk.context.checkpoint)) return chunk;
			}
		} catch (error) {
			this.#end(error);
			this.close();
			throw error;
		}
	}

	#finish(): { totals: Chunk | undefined; extremes: Chunk | undefined } {
		return { totals: this.#root.totals(), extremes: this.#root.extremes() };
	}

	#count(chunk: Chunk, limits: SizeLimits): void {
		this.#rows += chunk.rows;
		if (limits.maxBytes > 0) this.#bytes += chunk.byteSize;
		this.#isFull = !checkSize(limits, this.#rows, this.#bytes, "result", "TOO_MANY_ROWS_OR_BYTES");
		if (this.#isFull) this.#counters.add("OverflowBreak");
		if (this.#progress) {
			this.#progress.resultRows += chunk.rows;
			this.#progress.resultBytes += chunk.byteSize;
		}
		if (!this.#quota) return;
		const time = now();
		this.#quota.useResult(chunk, Number(time - this.#countedTime) / 1e9);
		this.#countedTime = time;
	}

	/** The row of `WITH TOTALS`; there after the last chunk. */
	totals(): Chunk | undefined {
		return (this.#last ?? this.#finish()).totals;
	}

	/** Two rows for the setting `extremes`; there after the last chunk. */
	extremes(): Chunk | undefined {
		return (this.#last ?? this.#finish()).extremes;
	}

	/** How many rows there were at least before `LIMIT`; nothing without one. */
	get rowsBeforeLimit(): number | undefined {
		const limits: LimitTransform[] = [];
		let sorted: number | undefined;
		const waiting = [{ operator: this.#root, limited: false }];
		for (const entry of waiting) {
			const { operator } = entry;
			let { limited } = entry;
			if (!limited && operator instanceof LimitTransform) {
				limits.push(operator);
				limited = true;
			} else if (limited && operator instanceof SortingTransform) {
				sorted = (sorted ?? 0) + operator.rowsRead;
				continue;
			}
			for (const input of operator.inputs) waiting.push({ operator: input, limited });
		}
		if (sorted !== undefined || limits.length === 0) return sorted;
		return limits.reduce((sum, limit) => sum + limit.rowsRead, 0);
	}

	/** Ends the query, wherever it is. A call of {@link next} that waits for rows gives nothing then. `error` is why nobody wants the rows. */
	close(error?: unknown): void {
		if (!this.#open) return;
		this.#open = false;
		this.#end(error);
		this.#root.close();
	}

	async *[Symbol.asyncIterator](): AsyncGenerator<Chunk, void> {
		try {
			for (let chunk = await this.next(); chunk; chunk = await this.next()) yield chunk;
		} finally {
			this.close();
		}
	}
}

/** Starts a query. Chunks come as they are asked for; it ends with the last one or with {@link PlanRun.close}. */
export function runPlan(step: PlanStep, context: QueryContext, limitResult = false): PlanRun {
	return new PlanRun(step, context, limitResult);
}

/** Runs a query to its end. */
export async function runToEnd(step: PlanStep, context: QueryContext): Promise<Chunk[]> {
	const chunks: Chunk[] = [];
	for await (const chunk of runPlan(step, context)) if (chunk.rows > 0) chunks.push(chunk);
	return chunks;
}
