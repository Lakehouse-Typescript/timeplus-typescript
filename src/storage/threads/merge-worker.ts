import "../../aggregates/index.ts";
import "../../functions/arrays/index.ts";
import "../../functions/core/index.ts";
import "../../functions/dates/index.ts";
import "../../functions/hashing/index.ts";
import "../../functions/json/index.ts";
import "../../functions/misc/index.ts";
import "../../functions/numbers/index.ts";
import "../../functions/text/index.ts";
import { readlinkSync } from "node:fs";
import { constants, setPriority } from "node:os";
import { basename } from "node:path";
import { parentPort, threadId, workerData } from "node:worker_threads";
import { isAggregateFunctionName } from "../../aggregates/index.ts";
import { EventCounters } from "../../common/counters.ts";
import { DbError, toDbError } from "../../common/errors.ts";
import { Settings } from "../../common/settings.ts";
import { type FunctionServices, findFunction } from "../../functions/function.ts";
import { type Engine, QueryContext, Session } from "../../interpreter/context.ts";
import { nextTurn } from "../../processors/turns.ts";
import { setServerTimeZone } from "../../types/index.ts";
import { DiskFiles } from "../disk-files.ts";
import { mergeParts } from "../mergetree/merge-task.ts";
import { loadPart } from "../mergetree/part.ts";
import { newProgress } from "../mergetree/part-log.ts";
import { PartName } from "../mergetree/part-name.ts";
import { schemaOfPlain } from "../mergetree/plain-schema.ts";
import type { PartSchema } from "../mergetree/schema.ts";
import type { FromThread, MergeTask, PlainContext, ThreadStart, ToThread } from "./messages.ts";

/** A thread that merges parts on the disk. It knows nothing of the engine but what comes with each merge. */

/** Milliseconds of work before messages are looked at. */
const TURN = 10;
/** Milliseconds between two reports about a merge. */
const REPORT = 50;
/** Schemas that are kept for the next merges of the same tables. */
const KEPT_SCHEMAS = 32;

/** The merge has to be done where the engine is. */
class NeedsEngine extends Error {}

/** An object that has only some of what its type promises. Who asks for more needs the engine. */
const partOf = <Whole extends object>(what: string, known: Partial<Whole>): Whole =>
	new Proxy(known as Whole, {
		get(target, name) {
			if (typeof name === "string" && !(name in target)) throw new NeedsEngine(`${what}.${name}`);
			return Reflect.get(target, name);
		},
	});

const { timeZone, typeTimeZone } = workerData as ThreadStart;
setServerTimeZone(typeTimeZone);

const engine = partOf<Engine>("engine", {
	settings: new Settings(),
	defaultDatabase: "default",
	timeZone,
	counters: new EventCounters(),
	access: undefined,
	services: partOf<FunctionServices>("services", {
		userFunctions: {
			find(name) {
				if (findFunction(name) || isAggregateFunctionName(name)) return undefined;
				throw new NeedsEngine(`function ${name}`);
			},
			sql: () => undefined,
			isAggregate: () => false,
			findAggregate: () => undefined,
		},
	}),
});

function contextOf({ settings, user, database }: PlainContext): QueryContext {
	const session = new Session(engine, user, { interface: "background" });
	session.currentDatabase = database;
	return new QueryContext(session, { internal: true, settings: new Settings(settings) });
}

const disks = new Map<string, DiskFiles>();

function diskOf(root: string): DiskFiles {
	let files = disks.get(root);
	if (!files) disks.set(root, (files = new DiskFiles(root)));
	return files;
}

const schemas = new Map<number, PartSchema>();

function schemaOf({ schemaId, schema: plain, schemaContext }: MergeTask): PartSchema {
	const known = schemas.get(schemaId);
	if (known) return known;
	let schema: PartSchema | undefined;
	try {
		schema = schemaOfPlain(plain, contextOf(schemaContext));
	} catch (error) {
		throw error instanceof NeedsEngine ? error : new NeedsEngine(String(error));
	}
	if (!schema) throw new NeedsEngine("the definition of the table has become another one");
	schemas.set(schemaId, schema);
	if (schemas.size > KEPT_SCHEMAS) schemas.delete(schemas.keys().next().value!);
	return schema;
}

const port = parentPort!;
const send = (message: FromThread): void => port.postMessage(message);
/** Merges that run now, by their ids. */
const running = new Map<number, { isStopped: boolean }>();

/** Bytes that this thread has in use. */
function memoryInUse(): number {
	const { heapUsed, external } = process.memoryUsage();
	return heapUsed + external;
}

/** Lets the thread of the engine go first if the machine is busy. Only Linux has a priority for each thread. */
function giveWay(): void {
	if (process.platform !== "linux") return;
	try {
		setPriority(Number(basename(readlinkSync("/proc/thread-self"))), constants.priority.PRIORITY_BELOW_NORMAL);
	} catch {
		// Not all systems allow it, and it works without.
	}
}

async function merge(task: MergeTask): Promise<void> {
	const { id, parts, target, rules, time, removesExpired, deduplicateBy, uuid, committedSequence } = task;
	const state = { isStopped: false };
	running.set(id, state);
	// This number begins at 0, for the thread of the engine.
	const progress = newProgress(threadId + 1);
	const report = () => ({ id, progress, memory: memoryInUse() });
	let turnStart = performance.now();
	let reported = turnStart;
	const check = (): void => {
		if (state.isStopped) throw new DbError("ABORTED", "Cancelled merging parts");
	};
	const pause = (): void | Promise<void> => {
		const now = performance.now();
		if (now - reported >= REPORT) {
			reported = now;
			send({ kind: "progress", ...report() });
		}
		check();
		if (now - turnStart < TURN) return;
		return nextTurn().then(() => {
			turnStart = performance.now();
			check();
		});
	};
	try {
		const schema = schemaOf(task);
		const read = (name: string): PartName => PartName.parse(name, task.schema.onlyKeys);
		const sources = parts.map(({ root, path, name }) => loadPart(diskOf(root), path, read(name), schema));
		const { content } = await mergeParts({
			files: diskOf(target.root),
			parts: sources,
			schema,
			rules,
			context: contextOf(task.context),
			name: read(target.name),
			path: target.path,
			time,
			removesExpired,
			deduplicateBy,
			uuid,
			committedSequence,
			progress,
			pause,
		});
		send({ kind: "done", ttl: content.ttl, ...report() });
	} catch (error) {
		if (error instanceof NeedsEngine) {
			send({ kind: "refused", reason: error.message, ...report() });
			return;
		}
		const { code, message } = toDbError(error);
		send({ kind: "failed", code, message, ...report() });
	} finally {
		running.delete(id);
	}
}

port.on("message", (message: ToThread) => {
	if (message.kind === "merge") void merge(message.task);
	else {
		const state = running.get(message.id);
		if (state) state.isStopped = true;
	}
});
giveWay();
send({ kind: "ready" });
