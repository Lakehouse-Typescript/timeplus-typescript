import { existsSync } from "node:fs";
import { availableParallelism } from "node:os";
import { fileURLToPath } from "node:url";
import { getHeapStatistics } from "node:v8";
import { Worker } from "node:worker_threads";
import { DbError } from "../../common/errors.ts";
import type { FunctionContext } from "../../functions/function.ts";
import type { Engine, QueryContext } from "../../interpreter/context.ts";
import { getServerTimeZone } from "../../types/index.ts";
import { DiskFiles } from "../disk-files.ts";
import type { Files } from "../files.ts";
import type { MergeRunner } from "../mergetree/merge-runner.ts";
import { type MergeRequest, mergeParts } from "../mergetree/merge-task.ts";
import { type DataPart, loadPart } from "../mergetree/part.ts";
import { newProgress } from "../mergetree/part-log.ts";
import { PartName } from "../mergetree/part-name.ts";
import { isMemorySize } from "../mergetree/part-output.ts";
import { folderOf } from "../mergetree/part-store.ts";
import { type PlainSchema, plainSchemaOf } from "../mergetree/plain-schema.ts";
import { poolThreads } from "../mergetree/pool.ts";
import type { PartSchema } from "../mergetree/schema.ts";
import type { WriteRequest } from "../stream/records.ts";
import type { AggregateTask, PieceResult } from "./aggregate-task.ts";
import { type Aggregation, aggregateInThreads } from "./aggregate-threads.ts";
import {
	type FromThread,
	type MergeTask,
	type NewPart,
	type Place,
	type PlainContext,
	type ThreadStart,
	type ToThread,
	taskStates,
	type WriteTask,
} from "./messages.ts";

/** Merges parts, writes new ones and groups rows in other threads of Node.js, so that queries and inserts go on meanwhile. */

export interface MergeThreadsOptions {
	/** The file with the code of a thread, instead of the one next to this file. */
	readonly file?: string | undefined;
	/** The least bytes, before compression, for which a thread is started, and for which one that runs is used. */
	readonly startSize?: number;
	readonly leastSize?: number;
	/** The most threads, if the configuration does not say less. */
	readonly most?: number;
	/** Milliseconds after which a thread that has nothing to do ends. */
	readonly idleTime?: number;
	/** Megabytes that the objects of a thread may take. */
	readonly memory?: number;
	/** Milliseconds that new rows wait for a thread to begin with them. */
	readonly patience?: number;
	readonly queries?: Partial<QueryShares>;
}

/** How the rows of a query are shared out. */
export interface QueryShares {
	/** The most threads that help with one query. */
	readonly most: number;
	/** Rows of a query from which on it asks for threads. */
	readonly leastRows: number;
	/** Rows of a piece, about. */
	readonly pieceRows: number;
	/** With more groups in a piece it does not pay to work in threads. */
	readonly mostGroups: number;
	/** Milliseconds that a thread has to be of use for, so that it is started. */
	readonly leastTime: number;
	/** For tests: only threads do pieces, unless they cannot. */
	readonly onlyThreads: boolean;
}

/** With fewer processors a thread would only take time from the engine. */
export const usualQueryThreads = availableParallelism() < 3 ? 0 : Infinity;

const usualShares: QueryShares = {
	most: usualQueryThreads,
	leastRows: 500_000,
	pieceRows: 2 ** 18,
	mostGroups: 20_000,
	// A start takes about a quarter of a second of a processor.
	leastTime: 500,
	onlyThreads: false,
};

/** After so many threads have ended by themselves, no more are started. */
const MOST_DEATHS = 3;
/** Milliseconds between looks at whether merges have to stop. */
const WATCH = 50;
/** Milliseconds that a thread has for stopping a merge before the thread is ended. */
const STOP_TIME = 5000;

/** The code of a thread stands next to this file, unless somebody has put all code into one file. */
function usualFile(): string | undefined {
	const own: string | undefined = import.meta.url;
	if (!own?.startsWith("file:")) return undefined;
	// Bundlers name their files `.mjs` too.
	return fileURLToPath(new URL(`./merge-worker${/\.\w+$/.exec(own)?.[0] ?? ".js"}`, own));
}

/** The task cannot be done in a thread, but it can here. */
class NotInThread extends Error {}

/** The task needs the engine. */
class Refused extends NotInThread {}

/** What a merge needs while it runs. */
type Watched = Pick<MergeRequest, "progress" | "pause">;

interface Running {
	readonly watched: Watched | undefined;
	readonly resolve: (parts: readonly NewPart[]) => void;
	readonly reject: (error: unknown) => void;
	/** Set when the merge has to stop, to the reason. */
	stopReason?: unknown;
	stoppedAt?: number;
}

/** Takes the answers of a thread that works on pieces of a query. */
export interface PieceClient {
	take(number: number, result: PieceResult): void;
	takeBack(number: number, reason: string): void;
	/** The thread has ended by itself. */
	lose(error: DbError): void;
}

/** A thread that works on pieces of a query. */
export interface PieceThread {
	begin(task: AggregateTask, client: PieceClient): void;
	/** The query wants nothing more. Work that is not done yet is left. Resolves when the thread needs nothing of the query any more. */
	leave(id: number): Promise<void>;
	/** Merges have the thread too. */
	readonly isShared: boolean;
}

/** A query with pieces for threads. */
export interface PieceWork {
	/** How many threads work on it. */
	readonly threads: number;
	/** How many more it has work for. */
	readonly wanted: number;
	join(thread: PieceThread): void;
}

export const contextOf = ({ settings }: FunctionContext | QueryContext, user: string, database: string): PlainContext => ({
	settings: new Map(settings.changes()),
	user,
	database,
});

/** One thread and the tasks that it has. */
class MergeThread implements PieceThread {
	readonly clients = new Map<number, PieceClient>();
	readonly running = new Map<number, Running>();
	/** It has written parts. */
	hasMerged = false;
	/** Bytes that it has said to use. */
	memory = 0;
	/** Queries that have ended, but that the thread still works on. */
	readonly #leaving = new Map<number, () => void>();
	readonly #worker: Worker;
	readonly #onEnd: (thread: MergeThread, error: Error | undefined) => void;
	/** Called when it is ready, and when it is done with a query. */
	readonly #onFree: (thread: MergeThread) => void;
	#isReady = false;
	#isEnding = false;
	#hasEnded = false;
	#watch: ReturnType<typeof setInterval> | undefined;

	constructor(
		file: string,
		start: ThreadStart,
		memory: number,
		onEnd: (thread: MergeThread, error: Error | undefined) => void,
		onFree: (thread: MergeThread) => void,
	) {
		this.#onEnd = onEnd;
		this.#onFree = onFree;
		this.#worker = new Worker(file, {
			name: "merges",
			workerData: start,
			// Flags of the program that began with other code do not fit all files.
			execArgv: file.endsWith(".ts") ? ["--experimental-strip-types", "--no-warnings"] : [],
			resourceLimits: { maxOldGenerationSizeMb: memory },
		});
		this.#worker.on("message", (message: FromThread) => this.#receive(message));
		this.#worker.on("error", (error: unknown) => this.#end(error instanceof Error ? error : new Error(String(error))));
		this.#worker.on("exit", () => this.#end(undefined));
		this.#worker.unref();
	}

	/** The code of the thread was loaded. */
	get isReady(): boolean {
		return this.#isReady;
	}

	get hasEnded(): boolean {
		return this.#hasEnded;
	}

	merge(task: MergeTask, request: MergeRequest): Promise<readonly NewPart[]> {
		return this.#run({ kind: "merge", task }, request);
	}

	/** Takes the task back if the thread has not begun after `patience` milliseconds. */
	write(task: WriteTask, patience: number): Promise<readonly NewPart[]> {
		const result = this.#run(
			{ kind: "write", task },
			undefined,
			task.batch.records.map(({ data }) => data.buffer as ArrayBuffer),
		);
		const { waiting, takenBack } = taskStates;
		const timer = setTimeout(() => {
			if (Atomics.compareExchange(task.state, 0, waiting, takenBack) !== waiting) return;
			this.running.get(task.id)?.reject(new NotInThread(`the thread did not begin within ${patience} ms`));
			this.#forget(task.id);
		}, patience);
		return result.finally(() => clearTimeout(timer));
	}

	#run(
		message: Extract<ToThread, { readonly kind: "merge" | "write" }>,
		watched?: Watched,
		transferred: ArrayBuffer[] = [],
	): Promise<readonly NewPart[]> {
		return new Promise((resolve, reject) => {
			try {
				this.#worker.postMessage(message, transferred);
			} catch (error) {
				reject(new NotInThread(String(error)));
				return;
			}
			this.running.set(message.task.id, { watched, resolve, reject });
			this.hasMerged = true;
			if (watched) this.#watch ??= setInterval(() => this.#look(), WATCH);
			// A program does not end while it merges, but it may while a thread waits.
			this.#worker.ref();
		});
	}

	begin(task: AggregateTask, client: PieceClient): void {
		this.#send({ kind: "query", task });
		this.clients.set(task.id, client);
		this.#worker.ref();
	}

	leave(id: number): Promise<void> {
		if (!this.clients.delete(id)) return Promise.resolve();
		this.#send({ kind: "end", id });
		return new Promise((resolve) => this.#leaving.set(id, resolve));
	}

	#leave(id: number): void {
		this.#leaving.get(id)?.();
		this.#leaving.delete(id);
		this.#relax();
		this.#onFree(this);
	}

	/** Lets the program end if there is nothing to do. But who has asked for the end of the thread is waiting for it. */
	#relax(): void {
		if (this.isIdle && !this.#isEnding) this.#worker.unref();
	}

	/** Nobody waits for what it does. */
	get isFree(): boolean {
		return this.running.size === 0 && this.clients.size === 0;
	}

	/** It does nothing at all. */
	get isIdle(): boolean {
		return this.isFree && this.#leaving.size === 0;
	}

	get isShared(): boolean {
		return this.running.size > 0;
	}

	#send(message: ToThread): void {
		this.#worker.postMessage(message);
	}

	/** Passes on that merges have to stop. */
	#look(): void {
		const now = performance.now();
		for (const [id, one] of this.running) {
			if (one.stoppedAt !== undefined) {
				if (now - one.stoppedAt > STOP_TIME) this.end();
				continue;
			}
			const stop = (error: unknown): void => {
				one.stopReason = error;
				one.stoppedAt = performance.now();
				this.#send({ kind: "stop", id });
			};
			try {
				const wait = one.watched?.pause();
				if (wait instanceof Promise) wait.catch(stop);
			} catch (error) {
				stop(error);
			}
		}
	}

	#receive(message: FromThread): void {
		if (message.kind === "ready") {
			this.#isReady = true;
			this.#onFree(this);
			return;
		}
		if (message.kind === "ended") {
			this.#leave(message.id);
			return;
		}
		this.memory = message.memory;
		if (message.kind === "piece") {
			this.clients.get(message.id)?.take(message.number, message.result);
			return;
		}
		if (message.kind === "returned") {
			this.clients.get(message.id)?.takeBack(message.number, message.reason);
			return;
		}
		const one = this.running.get(message.id);
		if (!one) return;
		if (one.watched) Object.assign(one.watched.progress, message.progress);
		if (message.kind === "progress") return;
		this.#forget(message.id);
		if (message.kind === "failed") one.reject(one.stopReason ?? new DbError(message.code, message.message));
		else if (message.kind === "refused") one.reject(new Refused(message.reason));
		else one.resolve(message.parts);
	}

	#forget(id: number): void {
		this.running.delete(id);
		if (this.running.size > 0) return;
		clearInterval(this.#watch);
		this.#watch = undefined;
		this.#relax();
	}

	/** Better for a merge or for new rows: with less to do, or one that has done this before. The others are for queries. */
	isBetterThan(other: MergeThread): boolean {
		return (
			(this.running.size - other.running.size ||
				this.clients.size - other.clients.size ||
				Number(other.hasMerged) - Number(this.hasMerged)) < 0
		);
	}

	/** Stops the thread, whatever it does. */
	end(): Promise<unknown> {
		this.#isEnding = true;
		return this.#worker.terminate();
	}

	#end(error: Error | undefined): void {
		if (this.#hasEnded) return;
		this.#hasEnded = true;
		this.memory = 0;
		// Other code learns of it first: it decides what becomes of the merges.
		this.#onEnd(this, error);
		const isMemory = (error as { code?: string } | undefined)?.code === "ERR_WORKER_OUT_OF_MEMORY";
		for (const client of [...this.clients.values()]) {
			client.lose(
				isMemory
					? outOfMemory("a thread for queries has run out of memory")
					: new DbError("ABORTED", "A thread that worked on the query has ended"),
			);
		}
		this.clients.clear();
		for (const id of [...this.#leaving.keys()]) this.#leave(id);
		for (const [id, { stopReason, reject }] of [...this.running]) {
			this.#forget(id);
			const failure = isMemory
				? outOfMemory("a thread for merges has run out of memory")
				: new NotInThread(`the thread has ended${error ? `: ${error.message}` : ""}`);
			reject(stopReason ?? failure);
		}
	}
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));
const outOfMemory = (reason: string): DbError => new DbError("MEMORY_LIMIT_EXCEEDED", `Memory limit exceeded: ${reason}`);
const sizeOf = ({ parts }: MergeRequest): number => parts.reduce((sum, part) => sum + part.totalSize.uncompressed, 0);

interface KnownSchema {
	readonly id: number;
	readonly plain: PlainSchema;
}

/** Where a folder is, if other threads can get at the disk. */
const placeOf = (files: Files, path: string): Place | undefined => (files instanceof DiskFiles ? { root: files.root, path } : undefined);

function load(files: Files, { path, ttl }: NewPart, name: PartName, schema: PartSchema): DataPart {
	const part = loadPart(files, path, name, schema);
	part.content.ttl.take(ttl);
	return part;
}

export class MergeThreads implements MergeRunner {
	readonly queries: QueryShares;
	readonly #file: string | undefined;
	readonly #startSize: number;
	readonly #leastSize: number;
	readonly #most: number;
	readonly #idleTime: number;
	readonly #memory: number;
	readonly #patience: number;
	readonly #threads = new Set<MergeThread>();
	/** Threads that will end if they get nothing to do. */
	readonly #idle = new Map<MergeThread, ReturnType<typeof setTimeout>>();
	/** What threads get to know of schemas. Undefined for those that need the engine. */
	readonly #schemas = new WeakMap<PartSchema, KnownSchema | undefined>();
	/** Those whose new rows need the engine, for example for the default of a column. */
	readonly #unwritable = new WeakSet<PartSchema>();
	/** Sizes of merges that ran out of memory. Without a thread, they would take the engine with them. */
	readonly #tooLarge = new WeakMap<PartSchema, number>();
	/** Queries that run and may get more threads. */
	readonly #works = new Set<PieceWork>();
	/** Milliseconds that queries have lately worked with fewer threads than they had work for, and when that was. */
	#missed = 0;
	#missedAt = 0;
	#schemaCount = 0;
	#taskCount = 0;
	#deaths = 0;
	#isOff = false;

	constructor(options: MergeThreadsOptions = {}) {
		this.queries = { ...usualShares, ...options.queries };
		this.#file = options.file ?? usualFile();
		this.#startSize = options.startSize ?? 8 * 2 ** 20;
		this.#leastSize = options.leastSize ?? 2 ** 18;
		this.#most = options.most ?? Math.max(1, Math.trunc(availableParallelism() / 2));
		this.#idleTime = options.idleTime ?? 60_000;
		this.#patience = options.patience ?? 200;
		this.#memory = options.memory ?? Math.ceil(getHeapStatistics().heap_size_limit / 2 ** 20);
	}

	get memory(): number {
		let sum = 0;
		for (const { memory } of this.#threads) sum += memory;
		return sum;
	}

	get threads(): number {
		return this.#threads.size;
	}

	/** Threads that do nothing at all. */
	get idle(): number {
		return [...this.#threads].filter((thread) => thread.isReady && thread.isIdle).length;
	}

	aggregate(aggregation: Aggregation): Promise<true> | undefined {
		return this.#isOff ? undefined : aggregateInThreads(this, aggregation);
	}

	async merge(request: MergeRequest): Promise<DataPart> {
		const task = this.#isOff ? undefined : this.#taskOf(request);
		const thread = task && this.#threadFor(request);
		if (!thread) return this.#mergeHere(request);
		const { engine } = request.context;
		const { files, path, name, schema, parts, progress } = request;
		// Files of the sources must stay until the thread has read them.
		for (const part of parts) part.readers++;
		try {
			const [part] = await thread.merge(task, request);
			return load(files, part!, name, schema);
		} catch (error) {
			if (error instanceof DbError && error.codeName === "MEMORY_LIMIT_EXCEEDED") this.#tooLarge.set(schema, sizeOf(request));
			if (!(error instanceof NotInThread)) throw error;
			if (!thread.hasEnded) this.#schemas.set(schema, undefined);
			engine.log("debug", "MergeThreads", `Merging into ${name} without a thread, since ${error.message}`);
			files.remove(path);
			Object.assign(progress, newProgress());
		} finally {
			for (const part of parts) part.readers--;
			this.#rest(thread);
		}
		return this.#mergeHere(request);
	}

	async #mergeHere(request: MergeRequest): Promise<DataPart> {
		if (sizeOf(request) >= (this.#tooLarge.get(request.schema) ?? Infinity))
			throw outOfMemory("a merge like this one has run out of it before");
		return mergeParts(request);
	}

	async write(request: WriteRequest): Promise<DataPart[] | undefined> {
		const { store, context } = request;
		if (this.#isOff || request.batch.records.reduce((sum, { data }) => sum + data.length, 0) < this.#leastSize) return undefined;
		const thread = this.#leastBusy((one) => one.isReady);
		const task = thread && this.#writeTaskOf(request);
		if (!task) return undefined;
		const { files, folder, schema } = store;
		this.#keep(thread);
		store.temporary.add(task.prefix);
		try {
			const written = await thread.write(task, this.#patience);
			const parts = written.map((part) => load(files, part, PartName.parse(part.name, task.schema.onlyKeys), schema));
			for (const { path } of parts) store.temporary.add(folderOf(path));
			return parts;
		} catch (error) {
			// Whatever it was, it is a matter of the caller if it happens again.
			if (error instanceof Refused) this.#unwritable.add(schema);
			context.engine.log(
				"debug",
				"MergeThreads",
				`Writing records from ${request.batch.start} on without a thread, since ${messageOf(error)}`,
			);
			for (const name of files.list(folder)) if (name.startsWith(task.prefix)) files.remove(`${folder}/${name}`);
			return undefined;
		} finally {
			store.temporary.delete(task.prefix);
			this.#rest(thread);
		}
	}

	#writeTaskOf({ store, context, batch }: WriteRequest): WriteTask | undefined {
		const { files, folder, schema, rules, dateColumn, places } = store;
		const { settings, metadata } = schema;
		const mayMove = places.disks.length > 1 || (metadata.ttl?.moves?.length ?? 0) > 0;
		if (mayMove || isMemorySize(settings, 0, 0) || this.#unwritable.has(schema)) return undefined;
		// Throws if there is no room.
		const bytes = batch.records.reduce((sum, { data }) => sum + data.length, 0);
		if (store.reserve({ bytes, moves: new Map(), isInsert: true }).files !== files) return undefined;
		const target = placeOf(files, folder);
		const known = target && this.#schemaOf(schema, dateColumn !== undefined);
		if (!known) return undefined;
		const id = ++this.#taskCount;
		const { records, header, ...rest } = batch;
		return {
			...this.#commonOf(id, known, schema, context),
			target,
			prefix: `tmp_insert_t${id}_`,
			dateColumn,
			rules,
			// The memory behind the bytes belongs to the log, the thread gets its own.
			batch: { ...rest, records: records.map(({ sn, data }) => ({ sn, data: data.slice() })) },
			header: header.map(({ name, type }) => ({ name, type: type.name })),
			state: new Int32Array(new SharedArrayBuffer(4)),
		};
	}

	#commonOf(id: number, { id: schemaId, plain }: KnownSchema, schema: PartSchema, context: QueryContext) {
		const { user, currentDatabase } = context.session;
		return {
			id,
			schemaId,
			schema: plain,
			schemaContext: contextOf(schema.metadata.sortingKey!.actions.context, user, currentDatabase),
			context: contextOf(context, user, currentDatabase),
		};
	}

	/** Whether a query could have a thread now. */
	get hasFree(): boolean {
		return this.#free().length > 0;
	}

	/** Those that have never merged come first, since they have not given way to all others on this machine. */
	#free(): MergeThread[] {
		const free = [...this.#threads].filter((thread) => thread.isReady && thread.isFree);
		return free.sort((a, b) => Number(a.hasMerged) - Number(b.hasMerged));
	}

	/** Gives a query the threads that are free now, and those that get free while it runs. */
	help(context: QueryContext, work: PieceWork): void {
		this.#works.add(work);
		for (const thread of this.#free().slice(0, work.wanted)) {
			this.#keep(thread);
			work.join(thread);
		}
		if (performance.now() - this.#missedAt > this.#idleTime) this.#missed = 0;
		// Many short queries have use for a thread too, though not the first of them.
		if (work.wanted > 0 && this.#missed > 0 && this.#missed >= this.queries.leastTime && this.#starting === 0) {
			this.#missed = 0;
			this.#add(context, 1);
		}
	}

	/** The query has ended after so many milliseconds. */
	endHelp(work: PieceWork, time: number, hadAll: boolean): void {
		this.#works.delete(work);
		// Give a pending worker a chance to help before timing the next short-query burst.
		// A long query can still request its own additional workers through startFor.
		if (hadAll || this.#starting > 0) return;
		this.#missed += time;
		this.#missedAt = performance.now();
	}

	/** Starts threads that join a query later, as many as pay if it goes on for `time` milliseconds without them. */
	startFor(context: QueryContext, { wanted }: PieceWork, time: number): void {
		this.#add(context, Math.min(wanted, Math.trunc(time / this.queries.leastTime)) - this.#starting);
	}

	/** Threads that load their code. */
	get #starting(): number {
		let count = 0;
		for (const thread of this.#threads) if (!thread.isReady) count++;
		return count;
	}

	/** Starts so many threads, or fewer if there would be too many. */
	#add(context: QueryContext, count: number): void {
		const room = Math.min(this.#most, poolThreads(context.engine)) - this.#threads.size;
		for (let i = 0; i < Math.min(count, room) && !this.#isOff; i++) {
			const thread = this.#start(context);
			if (thread) this.#rest(thread);
		}
	}

	/** Gives a thread to the query that has the fewest of those with work for one more. */
	#offer(thread: MergeThread): boolean {
		if (!thread.isReady || !thread.isFree || this.#isOff) return false;
		let best: PieceWork | undefined;
		for (const work of this.#works) if (work.wanted > 0 && (!best || work.threads < best.threads)) best = work;
		if (!best) return false;
		this.#keep(thread);
		best.join(thread);
		return true;
	}

	/** Waits until there are as many threads as there may be. */
	async warm(context: QueryContext): Promise<void> {
		while (!this.#isOff && this.idle < this.#most) {
			this.#add(context, this.#most);
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
	}

	/** What a thread has to know of a table. */
	schemaFor(schema: PartSchema, onlyKeys: boolean, context: QueryContext): (KnownSchema & { readonly context: PlainContext }) | undefined {
		const known = this.#schemaOf(schema, onlyKeys);
		const { user, currentDatabase } = context.session;
		return known && { ...known, context: contextOf(schema.metadata.sortingKey!.actions.context, user, currentDatabase) };
	}

	async close(): Promise<void> {
		this.#isOff = true;
		for (const timer of this.#idle.values()) clearTimeout(timer);
		this.#idle.clear();
		await Promise.all(Array.from(this.#threads, (thread) => thread.end()));
	}

	/** What a thread has to know. Undefined if the merge has to be done here. */
	#taskOf(request: MergeRequest): MergeTask | undefined {
		const { files, path, name, parts, schema, rules, context, parent } = request;
		if (parent || rules.mode === "aggregating") return undefined;
		const target = placeOf(files, path);
		const sources = parts.map((part) => {
			const place = part.inMemory ? undefined : placeOf(part.files, part.path);
			return place && { ...place, name: String(part.name) };
		});
		if (!target || !sources.every((place) => place !== undefined)) return undefined;
		const known = this.#schemaOf(schema, name.days !== undefined);
		if (!known) return undefined;
		return {
			...this.#commonOf(++this.#taskCount, known, schema, context),
			parts: sources,
			target: { ...target, name: String(name) },
			rules,
			time: request.time,
			removesExpired: request.removesExpired,
			deduplicateBy: request.deduplicateBy,
			uuid: request.uuid,
			committedSequence: request.committedSequence,
		};
	}

	#schemaOf(schema: PartSchema, onlyKeys: boolean): KnownSchema | undefined {
		if (this.#schemas.has(schema)) return this.#schemas.get(schema);
		const plain = plainSchemaOf(schema, onlyKeys);
		const known = plain && { id: ++this.#schemaCount, plain };
		this.#schemas.set(schema, known);
		return known;
	}

	/** The thread with the least to do, or a new one if all have something to do and there may be more. */
	#threadFor(request: MergeRequest): MergeThread | undefined {
		const { context } = request;
		const size = sizeOf(request);
		if (size < this.#leastSize) return undefined;
		let best = this.#leastBusy();
		const most = Math.min(this.#most, poolThreads(context.engine));
		if (size >= this.#startSize && this.#threads.size < most && (!best || best.running.size > 0)) best = this.#start(context) ?? best;
		if (best) this.#keep(best);
		return best;
	}

	#leastBusy(isWanted: (thread: MergeThread) => boolean = () => true): MergeThread | undefined {
		let best: MergeThread | undefined;
		for (const thread of this.#threads) {
			if (isWanted(thread) && (!best || thread.isBetterThan(best))) best = thread;
		}
		return best;
	}

	/** The thread gets something to do and does not end meanwhile. */
	#keep(thread: MergeThread): void {
		clearTimeout(this.#idle.get(thread));
		this.#idle.delete(thread);
	}

	#start({ engine }: QueryContext): MergeThread | undefined {
		try {
			if (this.#file === undefined) throw new Error("there is no file with its code");
			// In a program of one file, which a bundler has made.
			if (!existsSync(this.#file)) throw new Error(`there is no file ${this.#file}. Make it out of timeplus-typescript/merge-worker`);
			const start = { timeZone: engine.timeZone, typeTimeZone: getServerTimeZone() };
			const thread = new MergeThread(
				this.#file,
				start,
				this.#memory,
				(ended, error) => this.#onEnd(ended, error, engine),
				(free) => this.#rest(free),
			);
			this.#threads.add(thread);
			return thread;
		} catch (error) {
			this.#turnOff(engine, `cannot start one: ${messageOf(error)}`);
			return undefined;
		}
	}

	#turnOff(engine: Engine, reason: string): void {
		if (this.#isOff) return;
		this.#isOff = true;
		engine.log("warning", "MergeThreads", `Merges go on without threads of their own: ${reason}`);
	}

	#onEnd(thread: MergeThread, error: Error | undefined, engine: Engine): void {
		this.#threads.delete(thread);
		clearTimeout(this.#idle.get(thread));
		// An idle thread was ended by us.
		if (this.#idle.delete(thread) || this.#isOff) return;
		if (!thread.isReady) {
			this.#turnOff(engine, `cannot start one${error ? `: ${error.message}` : ""}`);
			return;
		}
		engine.log("error", "MergeThreads", `A thread for merges has ended${error ? `: ${error.message}` : ""}`);
		if (++this.#deaths >= MOST_DEATHS) this.#turnOff(engine, `${this.#deaths} of them have ended`);
	}

	/** A thread has nothing to do: a query gets it, or it ends after some time. */
	#rest(thread: MergeThread): void {
		if (!thread.isIdle || thread.hasEnded || this.#offer(thread) || this.#idle.has(thread)) return;
		const timer = setTimeout(() => {
			this.#threads.delete(thread);
			void thread.end();
		}, this.#idleTime);
		timer.unref();
		this.#idle.set(thread, timer);
	}
}
