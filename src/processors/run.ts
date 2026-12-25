import type { Header } from "../common/block.ts";
import { DbError, toDbError } from "../common/errors.ts";
import type { QueryContext } from "../interpreter/context.ts";
import { now } from "../interpreter/context.ts";
import type { Chunk } from "./chunk.ts";
import type { SizeLimits } from "./descriptions.ts";
import { checkSize, SpeedLimits, sizeLimits } from "./limits.ts";
import type { Next, Operator, Pace } from "./operator.ts";
import { LimitTransform } from "./operators/limit.ts";
import { SortingTransform } from "./operators/sorting.ts";
import { buildPlan, type PlanStep } from "./plan.ts";

/** Milliseconds that a query may work before other work has its turn. */
const TURN = 10;

/** Lets other work have its turn. */
export const nextTurn: () => Promise<void> =
	typeof setImmediate === "function"
		? () => new Promise((resolve) => setImmediate(resolve))
		: () =>
				new Promise((resolve) => {
					const { port1, port2 } = new MessageChannel();
					const receiver = port1 as { onmessage?: () => void; close(): void };
					receiver.onmessage = () => {
						receiver.close();
						resolve();
					};
					port2.postMessage(undefined);
				});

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

/** When something other than a query had the thread for the last time, as far as queries know. */
let turnStart = 0;

/** Gives the thread away in time and watches over the limits of one query. */
class QueryPace implements Pace {
	readonly #context: QueryContext;
	readonly #speed: SpeedLimits;
	readonly #limits;
	readonly #leafLimits;
	/** Seconds to wait before the query goes on, to keep to `max_execution_speed`. */
	#wait = 0;

	constructor(context: QueryContext) {
		const { settings } = context;
		this.#context = context;
		this.#speed = new SpeedLimits(settings);
		this.#limits = sizeLimits(settings, "max_rows_to_read", "max_bytes_to_read", "read_overflow_mode");
		this.#leafLimits = sizeLimits(settings, "max_rows_to_read_leaf", "max_bytes_to_read_leaf", "read_overflow_mode_leaf");
	}

	get #elapsed(): number {
		return Number(now() - this.#context.queryStart) / 1e9;
	}

	due(): boolean {
		this.#context.checkCancelled();
		return this.#wait > 0 || this.#context.root.restTime > 0 || performance.now() - turnStart > TURN;
	}

	async rest(): Promise<void> {
		const { root } = this.#context;
		const wait = this.#wait * 1000 + root.restTime;
		if (wait > 0) {
			this.#wait = 0;
			root.restTime = 0;
			await waitFor(wait, this.#context.abort.signal);
		} else await nextTurn();
		turnStart = performance.now();
		this.#context.checkCancelled();
	}

	/** Must be asked before a source is read. Returns false if there was enough reading. */
	mayRead(): boolean {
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
	}
}

/** Errors that say nothing about where they come from. */
const plainErrors = new Set(["TOO_MANY_ROWS_OR_BYTES", "QUOTA_EXCEEDED", "QUERY_WAS_CANCELLED", "QUERY_WAS_CANCELLED_BY_CLIENT"]);

/** Adds the name of the operator to errors that come out of it, and lets sources count their rows. */
function prepare(operator: Operator, pace: QueryPace, blamed: WeakSet<object>): void {
	const next = operator.next.bind(operator);
	const isSource = operator.inputs.length === 0;
	const blame = (thrown: unknown): never => {
		const error = toDbError(thrown);
		if (!blamed.has(error)) {
			blamed.add(error);
			if (operator.isNamedInErrors && !plainErrors.has(error.codeName)) error.addMessage(`While executing ${operator.name}`);
		}
		throw error;
	};
	const counted = (chunk: Chunk | undefined): Chunk | undefined => {
		if (chunk && isSource && !operator.countsItself) pace.count(chunk);
		if (chunk && isSource) stopped = !pace.mayRead();
		return chunk;
	};
	let stopped = false;
	operator.pace = pace;
	operator.next = (): Next => {
		if (stopped) return undefined;
		try {
			const chunk = next();
			if (chunk instanceof Promise) return isSource ? chunk.then(counted).catch(blame) : chunk.catch(blame);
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

/** A running query. Whoever starts one has to read it to the end or to call {@link close}. */
export class PlanRun implements AsyncIterable<Chunk> {
	readonly header: Header;
	readonly #root: Operator;
	readonly #operators: readonly Operator[];
	readonly #pace: QueryPace;
	readonly #counters: QueryContext["counters"];
	/** Called when there is nothing more to come, or nobody wants it. It may be called more than once. */
	onEnd: ((error?: unknown) => void) | undefined;
	/** Limits of the settings `max_result_rows` and so on. */
	readonly #limits: SizeLimits | undefined;
	#rows = 0;
	#bytes = 0;
	#isFull = false;
	#open = true;

	/** With `limitResult` the limits for the result of a whole query count. */
	constructor(step: PlanStep, context: QueryContext, limitResult = false) {
		if (limitResult) this.#limits = sizeLimits(context.settings, "max_result_rows", "max_result_bytes", "result_overflow_mode");
		this.#counters = context.counters;
		this.#root = buildPlan(step, context);
		this.header = this.#root.header;
		this.#operators = collect(this.#root, []);
		this.#pace = new QueryPace(context);
		const blamed = new WeakSet<object>();
		for (const [i, operator] of this.#operators.entries()) {
			operator.node = i;
			prepare(operator, this.#pace, blamed);
		}
	}

	/** The next chunk that has rows, or a context to tell of. */
	async next(): Promise<Chunk | undefined> {
		if (!this.#open) throw new DbError("LOGICAL_ERROR", "The query has ended");
		try {
			for (;;) {
				if (this.#isFull) {
					this.onEnd?.();
					return undefined;
				}
				if (this.#pace.due()) await this.#pace.rest();
				const next = this.#root.next();
				const chunk = next instanceof Promise ? await next : next;
				if (chunk && this.#limits) this.#count(chunk, this.#limits);
				if (!chunk) this.onEnd?.();
				if (!chunk || chunk.rows > 0 || chunk.context) return chunk;
			}
		} catch (error) {
			this.onEnd?.(error);
			this.close();
			throw error;
		}
	}

	#count(chunk: Chunk, limits: SizeLimits): void {
		this.#rows += chunk.rows;
		if (limits.maxBytes > 0) this.#bytes += chunk.byteSize;
		this.#isFull = !checkSize(limits, this.#rows, this.#bytes, "result", "TOO_MANY_ROWS_OR_BYTES");
		if (this.#isFull) this.#counters.add("OverflowBreak");
	}

	/** The row of `WITH TOTALS`; there after the last chunk. */
	totals(): Chunk | undefined {
		return this.#root.totals();
	}

	/** Two rows for the setting `extremes`; there after the last chunk. */
	extremes(): Chunk | undefined {
		return this.#root.extremes();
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

	/** Ends the query, wherever it is. */
	close(): void {
		if (!this.#open) return;
		this.#open = false;
		this.onEnd?.();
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
