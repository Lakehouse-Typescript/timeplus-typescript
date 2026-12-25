import { existsSync } from "node:fs";
import { availableParallelism } from "node:os";
import { fileURLToPath } from "node:url";
import { getHeapStatistics } from "node:v8";
import { Worker } from "node:worker_threads";
import { DbError, toDbError } from "../../common/errors.ts";
import type { FunctionContext } from "../../functions/function.ts";
import type { Engine, QueryContext } from "../../interpreter/context.ts";
import { getServerTimeZone } from "../../types/index.ts";
import { DiskFiles } from "../disk-files.ts";
import type { MergeRunner } from "../mergetree/merge-runner.ts";
import { type MergeRequest, mergeParts } from "../mergetree/merge-task.ts";
import { type DataPart, loadPart } from "../mergetree/part.ts";
import { newProgress, type PartProgress } from "../mergetree/part-log.ts";
import { type PlainSchema, plainSchemaOf } from "../mergetree/plain-schema.ts";
import { poolThreads } from "../mergetree/pool.ts";
import type { PartSchema } from "../mergetree/schema.ts";
import type { PartTtl } from "../mergetree/ttl-info.ts";
import type { FromThread, MergeTask, Place, PlainContext, ThreadStart, ToThread } from "./messages.ts";

/** Merges in other threads of Node.js, so that queries and inserts go on meanwhile. */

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
}

/** After so many threads have ended by themselves, no more are started. */
const MOST_DEATHS = 3;
/** Milliseconds between looks at whether merges have to stop. */
const WATCH = 50;
/** Milliseconds that a thread has for stopping a merge before the thread is ended. */
const PATIENCE = 5000;

/** The code of a thread stands next to this file, unless somebody has put all code into one file. */
function usualFile(): string | undefined {
	const own: string | undefined = import.meta.url;
	if (!own?.startsWith("file:")) return undefined;
	return fileURLToPath(new URL(own.endsWith(".ts") ? "./merge-worker.ts" : "./merge-worker.js", own));
}

/** The merge cannot be done in a thread, but it can here. */
class NotInThread extends Error {}

interface Running {
	readonly request: MergeRequest;
	readonly resolve: (ttl: PartTtl) => void;
	readonly reject: (error: unknown) => void;
	/** Set when the merge has to stop, to the reason. */
	stopReason?: unknown;
	stoppedAt?: number;
}

const contextOf = ({ settings }: FunctionContext | QueryContext, user: string, database: string): PlainContext => ({
	settings: new Map(settings.changes()),
	user,
	database,
});

/** One thread and the merges that it has to do. */
class MergeThread {
	readonly running = new Map<number, Running>();
	/** Bytes that it has said to use. */
	memory = 0;
	readonly #worker: Worker;
	readonly #onEnd: (thread: MergeThread, error: Error | undefined) => void;
	#isReady = false;
	#hasEnded = false;
	#watch: ReturnType<typeof setInterval> | undefined;

	constructor(file: string, start: ThreadStart, memory: number, onEnd: (thread: MergeThread, error: Error | undefined) => void) {
		this.#onEnd = onEnd;
		this.#worker = new Worker(file, {
			name: "merges",
			workerData: start,
			// Flags of the program that began with other code do not fit all files.
			execArgv: file.endsWith(".ts") ? ["--experimental-strip-types", "--no-warnings"] : [],
			resourceLimits: { maxOldGenerationSizeMb: memory },
		});
		this.#worker.on("message", (message: FromThread) => this.#receive(message));
		this.#worker.on("error", (error) => this.#end(error));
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

	/** Gives what is known about the `TTL` of the new part. */
	run(task: MergeTask, request: MergeRequest): Promise<PartTtl> {
		return new Promise((resolve, reject) => {
			try {
				this.#send({ kind: "merge", task });
			} catch (error) {
				reject(new NotInThread(String(error)));
				return;
			}
			this.running.set(task.id, { request, resolve, reject });
			// A program does not end while it merges, but it may while a thread waits.
			this.#worker.ref();
			this.#watch ??= setInterval(() => this.#look(), WATCH);
		});
	}

	#send(message: ToThread): void {
		this.#worker.postMessage(message);
	}

	/** Passes on that merges have to stop. */
	#look(): void {
		const now = performance.now();
		for (const [id, one] of this.running) {
			if (one.stoppedAt !== undefined) {
				if (now - one.stoppedAt > PATIENCE) this.end();
				continue;
			}
			const stop = (error: unknown): void => {
				one.stopReason = error;
				one.stoppedAt = performance.now();
				this.#send({ kind: "stop", id });
			};
			try {
				const wait = one.request.pause();
				if (wait instanceof Promise) wait.catch(stop);
			} catch (error) {
				stop(error);
			}
		}
	}

	#receive(message: FromThread): void {
		if (message.kind === "ready") {
			this.#isReady = true;
			return;
		}
		this.memory = message.memory;
		const one = this.running.get(message.id);
		if (!one) return;
		Object.assign(one.request.progress, message.progress satisfies PartProgress);
		if (message.kind === "progress") return;
		this.#forget(message.id);
		if (message.kind === "failed") one.reject(one.stopReason ?? new DbError(message.code, message.message));
		else if (message.kind === "refused") one.reject(new NotInThread(message.reason));
		else one.resolve(message.ttl);
	}

	#forget(id: number): void {
		this.running.delete(id);
		if (this.running.size > 0) return;
		clearInterval(this.#watch);
		this.#watch = undefined;
		this.#worker.unref();
	}

	/** Stops the thread, whatever it does. */
	end(): Promise<unknown> {
		return this.#worker.terminate();
	}

	#end(error: Error | undefined): void {
		if (this.#hasEnded) return;
		this.#hasEnded = true;
		this.memory = 0;
		// Other code learns of it first: it decides what becomes of the merges.
		this.#onEnd(this, error);
		const isMemory = (error as { code?: string } | undefined)?.code === "ERR_WORKER_OUT_OF_MEMORY";
		for (const [id, { stopReason, reject }] of [...this.running]) {
			this.#forget(id);
			const failure = isMemory
				? outOfMemory("a thread for merges has run out of memory")
				: new NotInThread(`the thread has ended${error ? `: ${error.message}` : ""}`);
			reject(stopReason ?? failure);
		}
	}
}

const outOfMemory = (reason: string): DbError => new DbError("MEMORY_LIMIT_EXCEEDED", `Memory limit exceeded: ${reason}`);
const sizeOf = ({ parts }: MergeRequest): number => parts.reduce((sum, part) => sum + part.totalSize.uncompressed, 0);

export class MergeThreads implements MergeRunner {
	readonly #file: string | undefined;
	readonly #startSize: number;
	readonly #leastSize: number;
	readonly #most: number;
	readonly #idleTime: number;
	readonly #memory: number;
	readonly #threads = new Set<MergeThread>();
	/** Threads that will end if they get nothing to do. */
	readonly #idle = new Map<MergeThread, ReturnType<typeof setTimeout>>();
	/** What threads get to know of schemas. Undefined for those that need the engine. */
	readonly #schemas = new WeakMap<PartSchema, { readonly id: number; readonly plain: PlainSchema } | undefined>();
	/** Sizes of merges that ran out of memory. Without a thread, they would take the engine with them. */
	readonly #tooLarge = new WeakMap<PartSchema, number>();
	#schemaCount = 0;
	#taskCount = 0;
	#deaths = 0;
	#isOff: boolean;

	constructor(options: MergeThreadsOptions = {}) {
		this.#file = options.file ?? usualFile();
		this.#startSize = options.startSize ?? 8 * 2 ** 20;
		this.#leastSize = options.leastSize ?? 2 ** 18;
		this.#most = options.most ?? Math.max(1, Math.trunc(availableParallelism() / 2));
		this.#idleTime = options.idleTime ?? 60_000;
		this.#memory = options.memory ?? Math.ceil(getHeapStatistics().heap_size_limit / 2 ** 20);
		this.#isOff = this.#file === undefined || !existsSync(this.#file);
	}

	get memory(): number {
		let sum = 0;
		for (const { memory } of this.#threads) sum += memory;
		return sum;
	}

	get threads(): number {
		return this.#threads.size;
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
			const ttl = await thread.run(task, request);
			const part = loadPart(files, path, name, schema);
			part.content.ttl.take(ttl);
			return part;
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
		const placeOf = (disk: MergeRequest["files"], folder: string): Place | undefined =>
			disk instanceof DiskFiles ? { root: disk.root, path: folder } : undefined;
		const target = placeOf(files, path);
		const sources = parts.map((part) => {
			const place = part.inMemory ? undefined : placeOf(part.files, part.path);
			return place && { ...place, name: String(part.name) };
		});
		if (!target || !sources.every((place) => place !== undefined)) return undefined;
		const known = this.#schemaOf(schema, name.days !== undefined);
		if (!known) return undefined;
		const { user, currentDatabase } = context.session;
		return {
			id: ++this.#taskCount,
			schemaId: known.id,
			schema: known.plain,
			schemaContext: contextOf(schema.metadata.sortingKey!.actions.context, user, currentDatabase),
			context: contextOf(context, user, currentDatabase),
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

	#schemaOf(schema: PartSchema, onlyKeys: boolean): { readonly id: number; readonly plain: PlainSchema } | undefined {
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
		let best: MergeThread | undefined;
		for (const thread of this.#threads) if (!best || thread.running.size < best.running.size) best = thread;
		const most = Math.min(this.#most, poolThreads(context.engine));
		if (size >= this.#startSize && this.#threads.size < most && (!best || best.running.size > 0)) best = this.#start(context) ?? best;
		if (best) {
			clearTimeout(this.#idle.get(best));
			this.#idle.delete(best);
		}
		return best;
	}

	#start({ engine }: QueryContext): MergeThread | undefined {
		try {
			const start = { timeZone: engine.timeZone, typeTimeZone: getServerTimeZone() };
			const thread = new MergeThread(this.#file!, start, this.#memory, (ended, error) => this.#onEnd(ended, error, engine));
			this.#threads.add(thread);
			return thread;
		} catch (error) {
			this.#turnOff(engine, `cannot start one: ${toDbError(error).message}`);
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

	/** Ends a thread that has nothing to do for some time. */
	#rest(thread: MergeThread): void {
		if (thread.running.size > 0 || thread.hasEnded || this.#idle.has(thread)) return;
		const timer = setTimeout(() => {
			this.#threads.delete(thread);
			void thread.end();
		}, this.#idleTime);
		timer.unref();
		this.#idle.set(thread, timer);
	}
}
