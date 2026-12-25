import type { Header } from "../common/block.ts";
import { whenReady } from "../functions/not-ready.ts";
import type { Files } from "../storage/files.ts";
import type { TemporaryData, TemporaryPurpose } from "../storage/temporary-data.ts";
import type { CheckpointStates } from "./checkpoint.ts";
import type { Chunk } from "./chunk.ts";
import { noCounts, type OperatorCounts } from "./operator-counts.ts";

/** A chunk, or a promise of one if it has to be waited for. `undefined` is the end. */
export type Next = Chunk | undefined | Promise<Chunk | undefined>;

/** Shares the thread between a query and all else that runs in it. */
export interface Pace {
	/** True when the query has worked long enough without a {@link rest}. Throws if the query has to end now. */
	due(): boolean;
	/** Lets other work go on. */
	rest(): Promise<void>;
	/** The query has a limit for memory, so operators should know how much they keep. */
	readonly limitsMemory?: boolean;
	/** Files for what an operator cannot keep in memory. The operator closes them. Gives nothing where there is no disk for them. */
	temporaryData?(purpose: TemporaryPurpose): TemporaryData | undefined;
	/** Returns false if the time of the query is over and it should give what it has. Throws if that is an error. */
	hasTime?(): boolean;
	/** Has an operator that was not there at the start treated like the others. */
	adopt?(operator: Operator): void;
	/** The folder for the states of streams that are not in memory. */
	readonly stateFiles?: Files | undefined;
}

/**
 * A running step of a query. Each operator pulls chunks from its inputs when it is asked for one itself.
 * Chunks without rows are allowed everywhere: streaming queries send them to carry a watermark or a checkpoint, or just to let time pass.
 */
export abstract class Operator {
	/** Name in `EXPLAIN PIPELINE`, for example `AggregatingTransform`. */
	abstract readonly name: string;
	/** Its errors get "While executing …" added. */
	readonly isNamedInErrors: boolean = true;
	readonly header: Header;
	readonly inputs: readonly Operator[];
	/** Number within the query, given when the query starts; names the state in checkpoints. */
	node = -1;
	/** Given when the query starts. */
	pace: Pace | undefined;
	/** What it has given since the start of the query. */
	readonly given: OperatorCounts = noCounts();
	/** For sources that add what they read to the progress of the query themselves. */
	readonly countsItself: boolean = false;

	constructor(header: Header, inputs: readonly Operator[] = []) {
		this.header = header;
		this.inputs = inputs;
	}

	/**
	 * From how many inputs side by side the chunks come, each of which has a watermark of its own. {@link ChunkContext.input} counts them
	 * from 0. Rows without it are from the first one, and chunks without rows and without it are for all of them.
	 */
	get streams(): number {
		return this.inputs.reduce((most, { streams }) => Math.max(most, streams), 1);
	}

	/** The next chunk. Must not be called again before the promise of the last call is settled, nor after the end. */
	abstract next(): Next;

	/** Totals of the input are not passed on, so that nobody needs them. */
	readonly dropsTotals: boolean = false;

	/** The row of `WITH TOTALS`; there after the end. */
	totals(): Chunk | undefined {
		return this.inputs[0]?.totals();
	}

	/** Reads only what {@link totals} needs of the right sides of joins, for a query that has its rows without reading any. */
	async readTotals(): Promise<void> {
		if (!this.dropsTotals) for (const input of this.inputs) await input.readTotals();
	}

	/** The rows with the least and the greatest values, for the setting `extremes`; there after the end. */
	extremes(): Chunk | undefined {
		return this.inputs[0]?.extremes();
	}

	/**
	 * Told before the first row is asked for that all rows are sorted later, and that no two of them are equal there if they differ in one of
	 * these columns. So groups with such keys can come in any order.
	 */
	allowAnyOrder(_columns: ReadonlySet<string>): void {}

	/** Told before the first row is asked for that these columns may be a {@link ColumnLate}, since most of their values are not wanted. */
	allowLate(_columns: ReadonlySet<string>): void {}

	/** Called once when the query ends for any reason, also in the middle. Closes the inputs too. */
	close(): void {
		for (const input of this.inputs) input.close();
	}

	/** Bytes that the operator keeps between chunks, approximately. Operators that keep much set this when they start. */
	heldBytes: () => number = () => 0;

	/** True if the operator keeps something between chunks that a checkpoint must save. */
	get hasState(): boolean {
		return false;
	}

	/** True while the operator gives old rows, which come before those that do not end. */
	get isInHistory(): boolean {
		return false;
	}

	/** Leaves out the old rows, since an earlier run of the query has seen them. */
	skipHistory(): void {}

	/** Takes the state of an earlier run over, before the first call of {@link next}. */
	restore(_states: CheckpointStates): void {}
}

/** Tells whether the rows of an operator are followed by totals. */
export const hasTotals = ({ name, dropsTotals, inputs }: Operator): boolean =>
	name === "TotalsHavingTransform" || (!dropsTotals && inputs.some(hasTotals));

/** Tells whether there is a join of totals below, which reads its right side before it gives anything. */
function joinsTotals(operator: Operator): boolean {
	const { name, dropsTotals, inputs } = operator;
	if (dropsTotals) return false;
	return name === "FillingRightJoinSide" ? hasTotals(operator) : inputs.some(joinsTotals);
}

/** An operator that makes at most one chunk out of each chunk. */
export abstract class Transform extends Operator {
	override readonly isNamedInErrors: boolean = false;
	readonly input: Operator;
	#done = false;
	#readsTotals = false;

	constructor(header: Header, input: Operator) {
		super(header, [input]);
		this.input = input;
	}

	/** Returns nothing to leave a chunk out. Chunks with a context must be passed on, even without rows. */
	protected abstract transform(chunk: Chunk): Chunk | undefined;

	/** Called at the end of the input; may give a last chunk. */
	protected finish(): Chunk | undefined {
		return undefined;
	}

	/** Makes the rest of the input unread: the next call gives the end. */
	protected stop(): void {
		this.#done = true;
	}

	/** The same before anything was read. Joins of totals read their right sides all the same. */
	protected stopAtStart(): void {
		this.#done = true;
		this.#readsTotals = joinsTotals(this.input);
	}

	next(): Next {
		if (this.#readsTotals) {
			this.#readsTotals = false;
			return this.input.readTotals().then(() => undefined);
		}
		while (!this.#done) {
			if (this.pace?.due()) return this.#later(this.#rested());
			const chunk = this.input.next();
			if (chunk instanceof Promise) return this.#later(chunk);
			if (!chunk) {
				this.#done = true;
				return whenReady(() => this.finish());
			}
			const result = whenReady(() => this.transform(chunk));
			if (result instanceof Promise) return this.#waited(result);
			if (result) return result;
		}
		return undefined;
	}

	async #waited(result: Promise<Chunk | undefined>): Promise<Chunk | undefined> {
		return (await result) ?? this.next();
	}

	async #rested(): Promise<Chunk | undefined> {
		await this.pace!.rest();
		return this.input.next();
	}

	async #later(first: Promise<Chunk | undefined>): Promise<Chunk | undefined> {
		let chunk = await first;
		while (chunk) {
			const taken = chunk;
			const made = whenReady(() => this.transform(taken));
			const result = made instanceof Promise ? await made : made;
			if (result) return result;
			if (this.#done) return undefined;
			chunk = await (this.pace?.due() ? this.#rested() : this.input.next());
		}
		this.#done = true;
		return whenReady(() => this.finish());
	}
}

/** An operator written as a generator, for steps that take in much before they give anything, or that have several inputs. */
export abstract class GeneratorOperator extends Operator {
	#running: AsyncGenerator<Chunk, void> | undefined;

	protected abstract run(): AsyncGenerator<Chunk, void>;

	/** All chunks of an input. */
	protected async *chunks(input: Operator): AsyncGenerator<Chunk, void> {
		for (;;) {
			if (this.pace?.due()) await this.pace.rest();
			const next = input.next();
			const chunk = next instanceof Promise ? await next : next;
			if (!chunk) return;
			yield chunk;
		}
	}

	/** To be called now and then in the middle of long work. */
	protected async breathe(): Promise<void> {
		if (this.pace?.due()) await this.pace.rest();
	}

	async next(): Promise<Chunk | undefined> {
		this.#running ??= this.run();
		const { value, done } = await this.#running.next();
		return done ? undefined : (value as Chunk);
	}
}
