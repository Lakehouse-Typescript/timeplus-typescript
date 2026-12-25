import type { Value } from "../columns/index.ts";
import { DbError, toDbError } from "../common/errors.ts";
import { parseValue } from "../interpreter/convert-value.ts";
import { type Engine, QueryContext, Session } from "../interpreter/context.ts";
import { executeQuery } from "../interpreter/execute.ts";
import { backQuote, quoteString } from "../parser/index.ts";
import { DefinitionStore, latest } from "../storage/definition-store.ts";
import { SystemLog } from "../storage/system/system-log.ts";
import { nameOf, type TableId } from "../storage/table.ts";
import { types } from "../types/index.ts";
import { type Checkpoint, checkpointText, parseCheckpoint } from "./checkpoint.ts";
import { nextRun, type Task, type TaskDefinition, timeoutOf } from "./definition.ts";
import { runTask } from "./query.ts";

/** Timers cannot wait for longer. */
const LONGEST_WAIT = 2 ** 31 - 1;
const NOT_FOUND = "error={error_code=674 error_message='NotFound: '}";

/** What came out of a run. */
export interface TaskRun {
	/** In milliseconds since 1970. */
	readonly start: number;
	readonly end: number;
	readonly checkpoint: Checkpoint;
	/** `OK`, or the error. */
	readonly result: string;
}

/** The tasks of an engine: runs each when its time has come, and keeps what they remember. */
export class Tasks {
	readonly #engine: Engine;
	readonly #store: DefinitionStore<TaskDefinition>;
	readonly #states: SystemLog;
	/** End the waits of tasks, by uuid. */
	readonly #timers = new Map<string, () => void>();
	/** The checkpoints after the last runs. A task that has changed starts with its first checkpoint again. */
	readonly #checkpoints = new Map<string, { readonly version: number; readonly checkpoint: Checkpoint }>();
	readonly #running = new Set<QueryContext>();
	#isStopped = false;

	constructor(engine: Engine) {
		this.#engine = engine;
		this.#store = new DefinitionStore(engine.files, "tasks");
		this.#states = new SystemLog(engine, "task_execution_state", 1000);
	}

	/** Sorted by database and name. */
	get all(): Task[] {
		return this.#store.all;
	}

	find(id: TableId): Task | undefined {
		return this.#store.find(id);
	}

	/** Waits for the time of every task. */
	start(): void {
		for (const task of this.#store.all) this.#schedule(task);
	}

	/** Ends the runs of tasks and starts no others. */
	stop(): void {
		this.#isStopped = true;
		for (const cancel of this.#timers.values()) cancel();
		this.#timers.clear();
		for (const context of this.#running) context.abort.abort(new DbError("QUERY_WAS_CANCELLED", "Query was cancelled"));
	}

	/** Makes a task, or changes the one with the name. */
	put(id: TableId, definition: TaskDefinition, user: string): void {
		this.#schedule(this.#store.put(id, definition, user));
	}

	/** Throws if there is no such task. */
	setPaused(id: TableId, isPaused: boolean, user: string): void {
		const task = this.#store.find(id);
		if (!task) throw new DbError("RESOURCE_NOT_FOUND", `Failed to load task ${id.name} in database ${id.database}, ${NOT_FOUND}`);
		const { definition } = latest(task);
		if (Boolean(definition.isPaused) !== isPaused) this.put(id, { ...definition, isPaused }, user);
	}

	remove(task: Task): void {
		this.#store.remove(task);
		this.#checkpoints.delete(task.uuid);
		this.#cancel(task);
	}

	#cancel({ uuid }: Task): void {
		this.#timers.get(uuid)?.();
		this.#timers.delete(uuid);
	}

	#schedule(task: Task): void {
		this.#cancel(task);
		const { definition } = latest(task);
		if (!definition.isPaused) this.#wait(task, nextRun(definition, Date.now()));
	}

	#wait(task: Task, time: number): void {
		if (this.#isStopped) return;
		const work = async (): Promise<void> => {
			// Timers can be a little early, and long waits have several.
			if (Date.now() < time) return this.#wait(task, time);
			await this.#runInTime(task);
			if (this.#store.isLatest(task)) this.#schedule(task);
		};
		const milliseconds = Math.min(Math.max(time - Date.now(), 0), LONGEST_WAIT);
		this.#timers.set(task.uuid, this.#engine.background.schedule(work, milliseconds, `task ${nameOf(task)}`));
	}

	async #runInTime(task: Task): Promise<void> {
		const context = new QueryContext(new Session(this.#engine, "", { interface: "background" }));
		try {
			await executeQuery(`SYSTEM EXECUTE TASK ${backQuote(task.database)}.${backQuote(task.name)}`, context);
		} catch (error) {
			this.#engine.log("error", "TaskScheduler", `Task execution fail: task=${nameOf(task)} error=${toDbError(error).message}`);
		}
	}

	/** Runs a task now. Errors of its query are part of the result. */
	async execute(id: TableId, outer: QueryContext): Promise<TaskRun> {
		const task = this.#store.find(id);
		if (!task) throw new DbError("UNKNOWN_TASK", `Failed to load task: name=${nameOf(id)}, ${NOT_FOUND}`);
		const { definition, version } = latest(task);
		if (definition.isPaused) throw new DbError("TASK_IS_DISABLED", `Task is disabled: name=${nameOf(id)}`);
		const { session, queryId, settings, internal, progress } = outer;
		const context = new QueryContext(session, { queryId, settings: settings.clone(), internal, progress });
		context.origin = outer.origin;
		context.quota = outer.root.quota;
		const stop = (): void => context.abort.abort(outer.abort.signal.reason);
		outer.abort.signal.addEventListener("abort", stop, { once: true });
		const start = Date.now();
		this.#logStart(task, start);
		const timeout = timeoutOf(definition);
		let isLate = false;
		const timer = setTimeout(
			() => {
				isLate = true;
				context.abort.abort();
			},
			Math.min(timeout, LONGEST_WAIT),
		);
		this.#running.add(context);
		let checkpoint: Checkpoint = new Map();
		const next = new Map<string, string>();
		let error: DbError | undefined;
		try {
			checkpoint = await this.#lastCheckpoint(task);
			await runTask(definition, checkpoint, next, context);
			checkpoint = new Map([...checkpoint, ...next]);
		} catch (thrown) {
			if (isLate) checkpoint = new Map([...checkpoint, ...next]);
			else error = toDbError(thrown);
		} finally {
			clearTimeout(timer);
			outer.abort.signal.removeEventListener("abort", stop);
			this.#running.delete(context);
			context.end(error);
		}
		const end = Date.now();
		let result = "OK";
		if (error) result = `${error.codeName}: DB::Exception: ${error.message}`;
		else if (isLate || end - start > timeout) {
			error = new DbError("TIMEOUT_EXCEEDED", "");
			result = "TIMEOUT_EXCEEDED: Task execution was timeout.";
		}
		const run = { start, end, checkpoint, result };
		if (this.#store.isLatest(task)) this.#checkpoints.set(task.uuid, { version, checkpoint });
		await this.#save(task, version, run);
		this.#logEnd(task, run, error?.code ?? 0, context);
		outer.checkCancelled();
		return run;
	}

	/** Where the last run of this version has ended. */
	async #lastCheckpoint({ uuid, versions }: Task): Promise<Checkpoint> {
		const { version, definition } = versions.at(-1)!;
		const known = this.#checkpoints.get(uuid);
		let last = known?.version === version ? known.checkpoint : undefined;
		if (!last) {
			const sql = `SELECT checkpoint FROM table(system.task_execution_state) WHERE uuid = ${quoteString(uuid)} AND version = ${version}`;
			const { rows } = await executeQuery(sql, new QueryContext(new Session(this.#engine), { internal: true }));
			let text = "";
			for await (const chunk of rows!) if (chunk.rows > 0) text = chunk.columns[0]!.get(chunk.rows - 1) as string;
			last = parseCheckpoint(text);
		}
		return last.size > 0 ? last : parseCheckpoint(definition.checkpoint ?? "");
	}

	get #node(): bigint {
		return BigInt(this.#engine.services.server?.nodeId ?? 1);
	}

	/** Values of the columns that all logs have. */
	#idOf({ database, name, uuid }: Task, time: number): Record<string, Value> {
		return { database, name, uuid: parseValue(uuid, types.uuid), node_id: this.#node, _tp_time: BigInt(time) };
	}

	async #save(task: Task, version: number, { start, end, checkpoint, result }: TaskRun): Promise<void> {
		this.#states.add({
			...this.#idOf(task, Date.now()),
			version,
			checkpoint: checkpointText(checkpoint),
			last_execution_node: this.#node,
			last_execution_start: BigInt(start),
			last_execution_end: BigInt(end),
			last_execution_result: result,
		});
		try {
			await this.#states.flush();
		} catch (error) {
			this.#engine.log("error", "TaskExecution", `Failed to save task execution state: error=${toDbError(error).codeName}`);
		}
	}

	#logState(id: Record<string, Value>, state: string, value: number, text = ""): void {
		const row = { ...id, dimension: "task", state_name: state, state_value: BigInt(value), state_string_value: text };
		this.#engine.addToLog?.("introspection_state_log", row);
	}

	#logStart(task: Task, start: number): void {
		this.#logState(this.#idOf(task, start), "execution_start", start);
	}

	#logEnd(task: Task, { start, end, result }: TaskRun, code: number, { progress }: QueryContext): void {
		const id = this.#idOf(task, Date.now());
		const { readRows, readBytes, writtenRows, writtenBytes } = progress;
		this.#logState(id, "execution_time_ms", end - start);
		this.#logState(id, "execution_result", code, result);
		const metrics = { read_rows: readRows, read_bytes: readBytes, written_rows: writtenRows, written_bytes: writtenBytes };
		// Nobody knows how much memory and time of the processor a query has taken here.
		for (const [name, value] of Object.entries({ ...metrics, peak_memory_usage: 0, cpu_time_ms: 0 })) this.#logState(id, name, value);
		this.#engine.addToLog?.("stream_metric_log", {
			...id,
			elapsed_ms: BigInt(end - start),
			type: "Task",
			read_rows: BigInt(readRows),
			read_bytes: BigInt(readBytes),
			written_rows: BigInt(writtenRows),
			written_bytes: BigInt(writtenBytes),
			external_ingress: false,
		});
	}
}
