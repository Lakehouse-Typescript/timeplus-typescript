import type { Header } from "../../common/block.ts";
import type { DbError } from "../../common/errors.ts";
import type { QueryContext } from "../../interpreter/context.ts";
import type { AggregationParams } from "../../processors/aggregation-params.ts";
import { Aggregator } from "../../processors/aggregator.ts";
import type { Operator } from "../../processors/operator.ts";
import {
	type Chain,
	type Counts,
	chainFor,
	chainOf,
	mergeGroups,
	type Piece,
	type PieceResult,
	partsOfPiece,
	piecesOf,
	saveGroups,
	taskOf,
} from "./aggregate-task.ts";
import { groupRows } from "./aggregate-work.ts";
import { contextOf, type MergeThreads, type PieceClient, type PieceThread } from "./merge-threads.ts";
import { OpenPieces } from "./open-pieces.ts";
import { OnlyHere } from "./plain-actions.ts";

/** The side of the engine: hands the pieces of an aggregation out, does some itself, and puts all together in the order of the rows. */

export interface Aggregation {
	readonly context: QueryContext;
	readonly input: Operator;
	readonly params: AggregationParams;
	/** Gets all groups, as if it had seen all rows one after the other. */
	readonly aggregator: Aggregator;
	/** Lets other work go on, and throws if the query has to end. */
	readonly breathe: () => Promise<void>;
	/** False if the query should end with what it has. Throws if it has to end without. */
	readonly hasTime: () => boolean;
	/** Has a new operator treated like those of the query. */
	readonly adopt: (operator: Operator) => void;
}

/** Milliseconds between looks at whether the query has to end while only threads work. */
const WATCH = 20;

type Outcome =
	| { readonly kind: "result"; readonly result: PieceResult }
	/** It has to be done here when all before it are done. */
	| { readonly kind: "here" }
	| { readonly kind: "failed"; readonly error: unknown };

let taskCount = 0;

/** Undefined if this is not for threads, or if none is free. */
export function aggregateInThreads(pool: MergeThreads, aggregation: Aggregation): Promise<true> | undefined {
	const { context, input, params } = aggregation;
	const { most, leastRows, pieceRows, mostGroups, onlyThreads } = pool.queries;
	if (most === 0) return undefined;
	const { user, currentDatabase } = context.session;
	try {
		const chain = chainOf(input);
		if (!chain) return undefined;
		const { parts } = chain.source;
		const rows = parts.reduce((sum, { part, ranges }) => sum + part.granularity.rowsInRanges(ranges), 0);
		if (rows === 0 || rows < leastRows) return undefined;
		const allowed = Math.min(most, context.settings.number("max_threads") - 1);
		if (allowed < 1) throw new OnlyHere("the setting max_threads");
		const pieces = piecesOf(chain, pieceRows);
		if (pieces.length < 2 && !onlyThreads) return undefined;
		const task = taskOf(++taskCount, chain, pieces, {
			context,
			params,
			mostGroups,
			plainContext: (one) => contextOf(one, user, currentDatabase),
			schemaOf: (schema, onlyKeys) => pool.schemaFor(schema, onlyKeys, context),
		});
		const threads = pool.borrow(context, Math.min(allowed, onlyThreads ? pieces.length : pieces.length - 1));
		if (threads.length === 0) throw new OnlyHere("no free thread");
		say(context, `Grouping ${rows} rows in ${pieces.length} pieces with ${threads.length} threads`);
		return new SharedAggregation(aggregation, chain, task, threads, onlyThreads).run();
	} catch (error) {
		if (!(error instanceof OnlyHere)) throw error;
		say(context, `Grouping without threads because of ${error.message}`);
		return undefined;
	}
}

const say = ({ engine }: QueryContext, message: string): void => engine.log("debug", "QueryThreads", message);

class SharedAggregation implements PieceClient {
	readonly #aggregation: Aggregation;
	readonly #chain: Chain;
	readonly #task: ReturnType<typeof taskOf>;
	readonly #pieces: readonly Piece[];
	readonly #open: OpenPieces;
	readonly #threads: readonly PieceThread[];
	readonly #parts;
	readonly #onlyThreads: boolean;
	/** The operators of the query itself, from the source on, which get the counts. */
	readonly #operators: readonly Operator[];
	readonly #outcomes: (Outcome | undefined)[] = [];
	/** The groups of so many pieces, from the first on, are in the aggregator of the query. */
	#done = 0;
	#lost: DbError | undefined;
	#wake: (() => void) | undefined;

	constructor(
		aggregation: Aggregation,
		chain: Chain,
		task: ReturnType<typeof taskOf>,
		threads: readonly PieceThread[],
		onlyThreads: boolean,
	) {
		this.#onlyThreads = onlyThreads;
		this.#aggregation = aggregation;
		this.#chain = chain;
		this.#task = task;
		this.#pieces = task.pieces;
		this.#open = new OpenPieces(task.pieces.length, task.open);
		this.#operators = [chain.source, ...chain.steps];
		this.#threads = threads;
		const seen = [...new Set(chain.source.parts.map(({ part }) => part))];
		this.#parts = seen.map((part, i) => ({ part, index: task.parts[i]!.index }));
	}

	take(number: number, result: PieceResult): void {
		this.#answer(number, { kind: "result", result });
	}

	takeBack(number: number, reason: string): void {
		say(this.#aggregation.context, `Grouping goes on without threads because of ${reason}`);
		this.#answer(number, { kind: "here" });
	}

	lose(error: DbError): void {
		this.#lost = error;
		this.#wake?.();
	}

	#answer(number: number, outcome: Outcome): void {
		// The thread of the query may have done the piece meanwhile.
		if (number >= this.#done) this.#outcomes[number] = outcome;
		this.#wake?.();
	}

	/** Names and types of the rows to group. */
	get #header(): Header {
		return this.#operators.at(-1)!.header;
	}

	async run(): Promise<true> {
		const { breathe, hasTime } = this.#aggregation;
		const { parts } = this;
		for (const { part } of parts) part.readers++;
		try {
			for (const thread of this.#threads) thread.begin(this.#task, this);
			while (this.#done < this.#pieces.length && hasTime()) {
				if (this.#lost) throw this.#lost;
				const outcome = this.#outcomes[this.#done];
				if (outcome?.kind === "failed") throw outcome.error;
				if (outcome?.kind === "result") this.#merge(outcome.result);
				else if (outcome?.kind === "here") await this.#direct();
				else await this.#goOn();
				await breathe();
			}
			return true;
		} finally {
			// The files have to stay until all threads are done with them, but the query does not wait for that.
			void Promise.all(this.#threads.map((thread) => thread.leave(this.#task.id))).then(() => {
				for (const { part } of parts) part.readers--;
			});
		}
	}

	get parts() {
		return this.#parts;
	}

	/** Does something useful until the groups of the next piece are there. */
	async #goOn(): Promise<void> {
		const isAlone = !this.#open.areShared;
		const number = this.#onlyThreads && !isAlone ? undefined : this.#open.take();
		if (number === this.#done) await this.#direct();
		else if (number !== undefined && isAlone) this.#outcomes[number] = { kind: "here" };
		else if (number !== undefined) await this.#apart(number);
		// A thread that has got a merge meanwhile may take long, and has a lower priority from now on.
		else if (!this.#onlyThreads && this.#threads.some((thread) => thread.isShared)) await this.#direct();
		else await this.#wait();
	}

	#wait(): Promise<void> {
		return new Promise((resolve) => {
			const timer = setTimeout(resolve, WATCH);
			this.#wake = () => {
				this.#wake = undefined;
				clearTimeout(timer);
				resolve();
			};
		});
	}

	/** Does a piece here whose rows are the next ones. */
	async #direct(): Promise<void> {
		const number = this.#done;
		const { count } = this.#chain.source.options;
		await this.#group(number, this.#aggregation.aggregator, Infinity, count);
		this.#outcomes[number] = undefined;
		this.#done++;
	}

	/** Does a piece here while those before it are not done yet. */
	async #apart(number: number): Promise<void> {
		const header = this.#header;
		const aggregator = new Aggregator(header, this.#aggregation.params);
		let readRows = 0;
		let readBytes = 0;
		const count = (rows: number, bytes: number): void => {
			readRows += rows;
			readBytes += bytes;
		};
		try {
			const isDone = await this.#group(number, aggregator, this.#task.mostGroups, count);
			if (isDone)
				this.#outcomes[number] = {
					kind: "result",
					result: { ...saveGroups(aggregator, header), readRows, readBytes, given: [], events: [] },
				};
			else {
				this.#open.keep();
				this.#outcomes[number] = { kind: "here" };
			}
		} catch (error) {
			this.#outcomes[number] = error instanceof OnlyHere ? { kind: "here" } : { kind: "failed", error };
		}
	}

	async #group(number: number, aggregator: Aggregator, most: number, count: (rows: number, bytes: number) => void): Promise<boolean> {
		const { adopt, breathe } = this.#aggregation;
		const chain = chainFor(this.#chain, partsOfPiece(this.#pieces[number]!, this.#parts), count);
		for (const operator of chain) adopt(operator);
		const isDone = await groupRows(chain, aggregator, most, breathe, most < Infinity);
		if (isDone) this.#count(chain.map(({ given }) => given));
		return isDone;
	}

	#count(given: readonly Counts[]): void {
		for (const [i, { rows, bytes, time }] of given.entries()) {
			const own = this.#operators[i]!.given;
			own.rows += rows;
			own.bytes += bytes;
			own.time += time;
		}
	}

	#merge(result: PieceResult): void {
		const { aggregator, context } = this.#aggregation;
		mergeGroups(aggregator, this.#header, result);
		this.#chain.source.options.count(result.readRows, result.readBytes);
		this.#count(result.given);
		for (const [event, count] of result.events) context.counters.add(event, count);
		this.#outcomes[this.#done++] = undefined;
	}
}
