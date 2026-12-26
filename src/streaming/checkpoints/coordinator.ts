import { DbError } from "../../common/errors.ts";
import type { Engine } from "../../interpreter/context.ts";
import type { CheckpointRequest } from "../../processors/checkpoint.ts";
import type { PlanRun } from "../../processors/run.ts";
import { FolderFiles } from "../../storage/disks/folder-files.ts";
import type { Files } from "../../storage/files.ts";
import { type CheckpointLimits, type CheckpointSettings, checkpointDelay, usualCheckpointLimits } from "./settings.ts";
import { CheckpointStore, type QueryFolder, type RoundWriter } from "./store.ts";

export interface CheckpointedQuery {
	readonly run: PlanRun;
	/** Id of the query, which names its states. */
	readonly id: string;
	readonly text: string;
	/** `recover` goes on with the states that there are, if there are any. */
	readonly mode: "subscribe" | "recover";
	readonly settings: CheckpointSettings;
	/** `checkpoint_settings` as it was written. */
	readonly settingsText: string;
	/** Seconds between checkpoints; 0 leaves it to the engine. */
	readonly interval: number;
	/** Writes down all that the query has given so far. A checkpoint counts only after that. */
	readonly flush?: (() => void | Promise<void>) | undefined;
	/** Milliseconds that the engine waits for a last checkpoint when it stops. That needs somebody who reads what the query gives. */
	readonly patience: number;
	/** Ends the query from outside. */
	readonly cancel: (error: DbError) => void;
}

/** What the checkpoints of a query have cost, for system tables. */
export interface CheckpointFacts {
	/** Number of the last one, or 0. */
	readonly epoch: number;
	/** Bytes. */
	readonly size: number;
	/** Milliseconds. */
	readonly duration: number;
	/** Milliseconds since 1970, or 0. */
	readonly time: number;
}

interface Waiter {
	resolve(): void;
	reject(error: unknown): void;
}

/** One round of saving. */
interface Pending {
	/** A new view waits for this round before acknowledging CREATE. */
	onCommitted?: () => void;
	readonly writer: RoundWriter;
	readonly start: number;
	readonly waiters: Waiter[];
	failure: unknown;
	/** The query ends with this error right after the round. */
	stop: DbError | undefined;
}

/** Saves the states of one running query from time to time. */
export class QueryCheckpoints {
	readonly id: string;
	readonly #engine: Engine;
	readonly #query: CheckpointedQuery;
	readonly #folder: QueryFolder;
	readonly #isLight: boolean;
	readonly #limits: CheckpointLimits;
	readonly #forget: () => void;
	#interval: number;
	#epoch = 0;
	#pending: Pending | undefined;
	#facts: CheckpointFacts = { epoch: 0, size: 0, duration: 0, time: 0 };
	#calledOff: (() => void) | undefined;
	#hasEnded = false;
	/** The last round has failed. */
	#mustRetry = false;

	constructor(engine: Engine, query: CheckpointedQuery, folder: QueryFolder, limits: CheckpointLimits, forget: () => void) {
		this.#engine = engine;
		this.#query = query;
		this.#folder = folder;
		this.#limits = limits;
		this.#forget = forget;
		this.#interval = query.interval || limits.wanted;
		this.id = query.id;
		const { run, mode, settings, settingsText, text } = query;
		const names = run.statefulNames;
		this.#isLight = settings.offsetsOnly || names.length === run.sources.length;
		if (mode === "recover" && folder.operators === undefined) {
			throw new DbError("CHECKPOINT_DOESNT_EXIST", `Cannot load checkpoint for query_id=${this.id}, key=dag, epoch=0`);
		}
		if (mode === "recover" && folder.isComplete && folder.query === text) {
			run.leaveOutAll();
			run.follow({ end: () => this.#end() });
			return;
		}
		const last = mode === "recover" ? folder.last : undefined;
		if (last) {
			this.#checkOperators(names);
			folder.keepOnly(last.epoch);
			run.restore(folder.load(last, settings.offsetsOnly));
			folder.setQuery(text);
			this.#epoch = last.epoch;
			this.#facts = { ...this.#facts, epoch: last.epoch, time: folder.used };
		} else folder.create({ query: text, settings: settingsText, operators: names });
		run.follow({ checkpoint: (request) => this.#finish(request), complete: () => this.#complete(), end: () => this.#end() });
		this.#schedule(last ? undefined : 0);
	}

	/** True if the query goes on with the states of an earlier run. */
	get isRecovered(): boolean {
		return this.#epoch > 0;
	}

	get facts(): CheckpointFacts {
		return this.#facts;
	}

	#checkOperators(current: readonly string[]): void {
		const saved = this.#folder.operators ?? [];
		const at = saved.findIndex((name, i) => name !== current[i]);
		const wrong = at >= 0 ? saved[at] : current[saved.length];
		if (wrong === undefined) return;
		throw new DbError(
			"RECOVER_CHECKPOINT_FAILED",
			`Found unmatched stateful processor '${wrong}': checkpointed=[${saved.join(", ")}], current=[${current.join(", ")}]`,
		);
	}

	/** Changes `checkpoint_interval`; less than 0 stops the checkpoints that come by themselves. */
	setInterval(seconds: number): void {
		this.#interval = seconds;
		this.#schedule();
	}

	#schedule(milliseconds?: number): void {
		this.#calledOff?.();
		this.#calledOff = undefined;
		if (this.#hasEnded || this.#interval < 0) return;
		this.#calledOff = this.#engine.background.schedule(() => this.#begin(), milliseconds ?? this.#delay(), "Checkpoint");
	}

	/** Send a barrier before the view starts reading, even when the first timer has not fired. */
	checkpointOnStart(onCommitted: () => void): void {
		this.#calledOff?.();
		this.#calledOff = undefined;
		const pending = this.#pending ?? this.#request();
		pending.onCommitted = onCommitted;
	}

	/** Asks for a checkpoint, unless there is one on its way or nothing to save. */
	#begin(): void {
		this.#calledOff = undefined;
		if (this.#hasEnded || this.#pending) return;
		if (this.#mustRetry || this.#query.run.sources.some(({ hasNews }) => hasNews)) this.#request();
		else this.#schedule(Math.min(this.#retryDelay(), this.#delay()));
	}

	#delay(): number {
		const { size, duration } = this.#facts;
		return checkpointDelay({ wanted: this.#interval, isLight: this.#isLight, size, duration }, this.#limits);
	}

	#request(): Pending {
		const epoch = this.#epoch + 1;
		const pending: Pending = { writer: this.#folder.begin(epoch), start: Date.now(), waiters: [], failure: undefined, stop: undefined };
		this.#pending = pending;
		const { run, settings } = this.#query;
		const offsets = new Set(settings.offsetsOnly ? run.sources.map(({ node }) => node) : []);
		const isWanted = (node: number): boolean => pending.failure === undefined && (!settings.offsetsOnly || offsets.has(node));
		// The query goes on after an error, and there is another try later.
		const request: CheckpointRequest = {
			epoch,
			save(node, version, write) {
				if (!isWanted(node)) return;
				try {
					pending.writer.save(node, version, write);
				} catch (error) {
					pending.failure = error;
				}
			},
			async saveInSteps(node, version, write) {
				if (!isWanted(node)) return;
				try {
					await pending.writer.saveInSteps(node, version, write);
				} catch (error) {
					pending.failure = error;
				}
			},
			finished() {},
		};
		for (const source of run.sources) source.requestCheckpoint(request);
		return pending;
	}

	/** The request has come through the query. */
	async #finish(request: CheckpointRequest): Promise<void> {
		const pending = this.#pending;
		if (!pending || pending.writer.epoch !== request.epoch) return;
		const { writer, waiters } = pending;
		// An error here is one of the query.
		await this.#query.flush?.();
		if (pending.failure === undefined) await this.#commit(pending);
		// The query may have ended in the meantime.
		if (this.#pending !== pending) return;
		this.#mustRetry = pending.failure !== undefined;
		if (this.#mustRetry) {
			writer.abandon();
			this.#engine.log("error", "CheckpointCoordinator", `Cannot save the states of query=${this.id}: ${String(pending.failure)}`);
		}
		request.finished();
		this.#pending = undefined;
		for (const waiter of waiters) {
			if (this.#mustRetry) waiter.reject(pending.failure);
			else waiter.resolve();
		}
		if (pending.onCommitted) {
			if (this.#mustRetry) throw pending.failure;
			pending.onCommitted();
		}
		if (pending.stop && !this.#mustRetry) throw pending.stop;
		this.#schedule(this.#mustRetry ? this.#retryDelay() : undefined);
	}

	async #commit(pending: Pending): Promise<void> {
		const { writer, start } = pending;
		try {
			await writer.written();
			if (this.#pending !== pending) return;
			writer.commit();
			this.#epoch = writer.epoch;
			this.#facts = { epoch: writer.epoch, size: writer.size, duration: Date.now() - start, time: Date.now() };
			this.#folder.keepOnly(writer.epoch);
		} catch (error) {
			pending.failure = error;
		}
	}

	#retryDelay(): number {
		const delay = 5000 + Math.random() * 10_000;
		return this.#interval > 0 ? Math.min(delay, this.#interval * 1000) : delay;
	}

	/** Saves the states now and ends the query with an error right after that, so that it can go on from there without a gap. */
	async saveAndStop(error: DbError, milliseconds: number): Promise<void> {
		if (this.#hasEnded) return;
		this.#calledOff?.();
		const pending = this.#pending ?? this.#request();
		pending.stop = error;
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			await new Promise<void>((resolve, reject) => {
				pending.waiters.push({ resolve, reject });
				const late = (): void => {
					reject(new DbError("TIMEOUT_EXCEEDED", `The checkpoint of query=${this.id} takes longer than ${milliseconds} ms`));
				};
				timer = setTimeout(late, milliseconds);
			});
		} catch (failure) {
			pending.stop = undefined;
			throw failure;
		} finally {
			clearTimeout(timer);
		}
	}

	/** The query has given all its rows. Another run must not give them again. */
	async #complete(): Promise<void> {
		await this.#query.flush?.();
		this.#folder.markComplete();
	}

	/** The same because the engine stops. Without a last checkpoint the query goes on from the one before. */
	async stop(error: DbError): Promise<void> {
		try {
			await this.saveAndStop(error, this.#query.patience);
		} catch (failure) {
			this.#engine.log("warning", "CheckpointCoordinator", `No last checkpoint for query=${this.id}: ${String(failure)}`);
			this.cancel(error);
		}
	}

	cancel(error: DbError): void {
		this.#query.cancel(error);
	}

	#end(): void {
		this.#hasEnded = true;
		this.#calledOff?.();
		const pending = this.#pending;
		this.#pending = undefined;
		if (pending) {
			pending.writer.abandon();
			// Nothing more can be saved, but whoever wanted the query to end has got that.
			for (const waiter of pending.waiters) waiter.resolve();
		}
		this.#forget();
	}
}

/** Looks after the states of all queries that can go on after a restart. */
export class CheckpointCoordinator {
	readonly #engine: Engine;
	readonly #store: CheckpointStore;
	readonly #limits: CheckpointLimits;
	readonly #running = new Map<string, QueryCheckpoints>();
	#isStopped = false;

	/** The states are in the folder `checkpoint` beside the data, or in `files`. */
	constructor(engine: Engine, { files, limits }: { files?: Files | undefined; limits?: Partial<CheckpointLimits> | undefined } = {}) {
		this.#engine = engine;
		this.#store = new CheckpointStore(files ?? new FolderFiles(engine.files, "checkpoint"));
		this.#limits = { ...usualCheckpointLimits, ...limits };
	}

	start(): void {
		this.#removeUnused();
	}

	/** The states of a materialized view stay for as long as there is the view, even if it is paused. */
	#removeUnused(): void {
		const { unusedTime, unusedCheck } = this.#limits;
		const views = new Set<string>();
		for (const database of this.#engine.catalog.databases()) {
			for (const name of database.tableNames()) views.add(viewQueryId(database.table(name)?.id ?? { database: database.name, name }));
		}
		for (const folder of this.#store.folders()) {
			const { id } = folder;
			if (this.#running.has(id) || views.has(id) || Date.now() - folder.used < unusedTime * 1000) continue;
			folder.remove();
			this.#engine.log("information", "CheckpointCoordinator", `Removed the states of query=${id}, which were not used any more`);
		}
		this.#engine.background.schedule(() => this.#removeUnused(), unusedCheck * 1000, "Checkpoint");
	}

	/** Has to be called before the query gives anything. */
	register(query: CheckpointedQuery): QueryCheckpoints {
		const { id } = query;
		if (this.#isStopped) throw new DbError("QUERY_WAS_CANCELLED", "The server is shutting down");
		if (this.#running.has(id)) {
			const message = `Failed to register query=${id} since the query id already exists`;
			throw new DbError("QUERY_WITH_SAME_ID_IS_ALREADY_RUNNING", message);
		}
		const checkpoints = new QueryCheckpoints(this.#engine, query, this.#store.folder(id), this.#limits, () => {
			if (this.#running.get(id) === checkpoints) this.#running.delete(id);
		});
		this.#running.set(id, checkpoints);
		return checkpoints;
	}

	hasStates(id: string): boolean {
		const folder = this.#store.folder(id);
		return folder.isComplete || folder.last !== undefined;
	}

	/** Bytes that the states of a query take. */
	storageSize(id: string): number {
		return this.#store.folder(id).size;
	}

	/** The text of a query that can go on. */
	savedQuery(id: string): string {
		const text = this.#store.folder(id).query;
		if (text === undefined) throw new DbError("RESOURCE_NOT_FOUND", `Can't find query=${id}`);
		return text;
	}

	/** Forgets the states of a query, and ends it if it runs. */
	remove(id: string): void {
		this.#running.get(id)?.cancel(new DbError("QUERY_WAS_CANCELLED", "Query was cancelled"));
		this.#store.folder(id).remove();
	}

	/** Saves the states of all queries for the last time and ends them. */
	async stop(): Promise<void> {
		this.#isStopped = true;
		const error = new DbError("QUERY_WAS_CANCELLED", "The server is shutting down");
		await Promise.all(Array.from(this.#running.values(), (checkpoints) => checkpoints.stop(error)));
	}
}

export const isViewQuery = (queryId: string): boolean => queryId.startsWith(".mv-");

/** Id of the query that fills a materialized view. */
export const viewQueryId = ({ uuid, database, name }: { uuid?: string | undefined; database: string; name: string }): string =>
	`.mv-${uuid ?? `${database}.${name}`}`;
