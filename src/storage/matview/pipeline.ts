import { Block, type Header, type NameAndType } from "../../common/block.ts";
import { DbError, toDbError } from "../../common/errors.ts";
import { digest, sha256 } from "../../common/hash/digest.ts";
import { castColumn } from "../../interpreter/cast.ts";
import type { Engine, QueryContext } from "../../interpreter/context.ts";
import { prepareStatement } from "../../interpreter/execute.ts";
import { interpretQuery, type QueryInterpreter } from "../../interpreter/query.ts";
import { QueryLife } from "../../interpreter/query-life.ts";
import { keepStates } from "../../interpreter/resumable.ts";
import { startPlan } from "../../interpreter/run-query.ts";
import { changeSettings } from "../../interpreter/setting-changes.ts";
import { TableWriter } from "../../interpreter/table-writer.ts";
import type { SelectUnion, SettingChange } from "../../parser/ast.ts";
import { cloneNode, formatNode } from "../../parser/index.ts";
import { setPipelineCounts } from "../../processors/pipeline-counts.ts";
import type { PlanRun } from "../../processors/run.ts";
import type { SequenceRange, SourceFacts } from "../../processors/streaming-source.ts";
import { type CheckpointFacts, type QueryCheckpoints, viewQueryId } from "../../streaming/checkpoints/index.ts";
import { noTraffic, type Traffic } from "../activity.ts";
import { endlessContext } from "../background-context.ts";
import type { ColumnDescription } from "../columns.ts";
import { encodeRecord, operations } from "../nativelog/record.ts";
import { StreamSource } from "../stream/source.ts";
import { nameOf, type Table, type TableId } from "../table.ts";
import { DeadLetters } from "./dead-letters.ts";
import { backoff, isPassing, isPermanent, isPoison, LONGEST_WAIT } from "./recovery.ts";

/** What the query of a materialized view does at the moment. */
export type PipelineStatus =
	"None" | "Initializing" | "Checking" | "Building" | "Executing" | "Error" | "Paused" | "AutoRecovering" | "Resuming" | "Recovering";

/** The view that a pipeline works for. */
export interface PipelineOwner {
	readonly id: TableId;
	readonly select: SelectUnion;
	/** False if the rows go into another table. */
	readonly hasInner: boolean;
	/** The table that takes the rows. Throws if it is not there. */
	target(): Table;
	/** Throws if something that the query reads from is not there yet. */
	checkSources(context: QueryContext): Promise<void>;
}

/** Milliseconds that `SYSTEM PAUSE …` and `ALTER` wait for a last checkpoint. */
const STOP_TIME = 10_000;
/** The same when the engine stops. */
const LAST_TIME = 60_000;
const FIRST_CHECK = 100;
const LONGEST_CHECK = 5000;

/** A query that has been started. */
interface Attempt {
	readonly context: QueryContext;
	/** Settled once nothing of it runs any more. */
	readonly ended: Promise<void>;
	readonly end: () => void;
	/** Milliseconds since 1970 when the first rows were asked for. */
	startTime?: number;
	readonly life: QueryLife;
	run?: PlanRun;
	writer?: TableWriter;
	checkpoints?: QueryCheckpoints | undefined;
	isConsistentWithoutCheckpoint?: boolean;
}

/** What is known of a query without running it. */
export interface QueryShape {
	readonly header: Header;
	readonly statefulNames: readonly string[];
	readonly isConsistentWithoutCheckpoint: boolean;
}

export interface PipelineFacts {
	readonly status: PipelineStatus;
	readonly error: DbError | undefined;
	/** Milliseconds since 1970 when the error came. */
	readonly errorTime: number;
	readonly retries: number;
	/** This and the next one are those of the last query if there is none at the moment. */
	readonly checkpoint: CheckpointFacts | undefined;
	readonly sources: readonly SourceFacts[];
}

const stopped = (message = "Materialized view is stopped"): DbError => new DbError("MATERIALIZED_VIEW_STOPPED", message);

/** Runs the query of a materialized view for ever: starts it again after errors, and pauses or changes it when it is told to. */
export class ViewPipeline {
	readonly #engine: Engine;
	readonly #owner: PipelineOwner;
	readonly #letters: DeadLetters;
	/** What the queries of the view have read and written so far. */
	readonly traffic: Traffic = noTraffic();
	#status: PipelineStatus = "None";
	/** True while {@link #work} runs. */
	#isActive = false;
	#working: Promise<void> = Promise.resolve();
	#attempt: Attempt | undefined;
	/** What to do once the running query has ended because of {@link #interrupt}. */
	#wanted: PipelineStatus | undefined;
	/** Ends a wait. */
	#wake: (() => void) | undefined;
	/** Waits until the query has been built for the first time. */
	#validation: { resolve(): void; reject(error: unknown): void } | undefined;
	/** `pause_on_start` counts until the query has been built once. */
	#mayPauseOnStart = true;
	/** Records to go on with, if that is known better than from the last checkpoint. */
	#points: readonly number[] | undefined;
	/** Records that are left out, by source, since the query fails with them. */
	#leftOut: SequenceRange[][] = [];
	/** The rows that the query has failed with are left out from now on. */
	#hasSkipped = false;
	#retries = 0;
	#sameErrors = { codeName: "", count: 0 };
	#error: DbError | undefined;
	#errorTime = 0;
	#last: Pick<PipelineFacts, "checkpoint" | "sources"> = { checkpoint: undefined, sources: [] };

	constructor(engine: Engine, owner: PipelineOwner) {
		this.#engine = engine;
		this.#owner = owner;
		this.#letters = new DeadLetters(engine, owner);
	}

	get #queryId(): string {
		return viewQueryId(this.#owner.id);
	}

	get status(): PipelineStatus {
		return this.#status;
	}

	get facts(): PipelineFacts {
		const { run, checkpoints } = this.#attempt ?? {};
		return {
			status: this.#status,
			error: this.#error,
			errorTime: this.#errorTime,
			retries: this.#retries,
			checkpoint: checkpoints?.facts ?? this.#last.checkpoint,
			sources: run?.sources.map((source) => source.facts) ?? this.#last.sources,
		};
	}

	#log(level: "debug" | "information" | "warning" | "error", message: string): void {
		this.#engine.log(level, nameOf(this.#owner.id), message);
	}

	/** Starts the query of a new view, and waits until it is sure that it can run. */
	async create(): Promise<void> {
		const validated = new Promise<void>((resolve, reject) => {
			this.#validation = { resolve, reject };
		});
		this.#start("Initializing");
		await validated;
	}

	/** Goes on with the query of a view that was there before. */
	attach(): void {
		this.#start("Initializing");
	}

	#start(status: PipelineStatus): void {
		this.#status = status;
		this.#isActive = true;
		this.#wanted = undefined;
		this.#working = this.#work();
	}

	async #work(): Promise<void> {
		while (this.#isActive) {
			if (this.#status === "Paused" || this.#status === "Error") {
				await this.#sleep();
				continue;
			}
			const attempt = this.#open();
			this.#attempt = attempt;
			let failure: DbError | undefined;
			try {
				await this.#execute(attempt);
			} catch (error) {
				failure = toDbError(error);
			}
			if (this.#wanted === undefined && this.#isActive && failure) {
				// The states of the query are needed to find out where it can go on.
				await this.#prepareRestart(attempt, failure);
			}
			const { checkpoint, sources } = this.facts;
			this.#last = { checkpoint, sources };
			this.#close(attempt, failure);
			this.#attempt = undefined;
			attempt.end();
			if (this.#wanted !== undefined) {
				this.#status = this.#wanted;
				this.#wanted = undefined;
				continue;
			}
			// A query that has worked for a while has got over the errors before.
			if (attempt.startTime !== undefined && Date.now() - attempt.startTime > LONGEST_WAIT) this.#retries = 0;
			if (this.#isActive && failure) await this.#recover(failure, attempt);
		}
	}

	/** Waits until somebody changes the status, or for some time. */
	async #sleep(milliseconds?: number): Promise<void> {
		await new Promise<void>((resolve) => {
			const timer = milliseconds === undefined ? undefined : setTimeout(resolve, milliseconds);
			this.#wake = () => {
				clearTimeout(timer);
				resolve();
			};
		});
		this.#wake = undefined;
	}

	#newContext(): QueryContext {
		return endlessContext(this.#engine, this.#queryId);
	}

	#open(): Attempt {
		const context = this.#newContext();
		let end = (): void => {};
		const ended = new Promise<void>((resolve) => {
			end = resolve;
		});
		return { context, life: new QueryLife(context), ended, end };
	}

	#close({ run, writer, life }: Attempt, error: unknown): void {
		run?.close();
		writer?.abort(error);
		life.end(error);
	}

	/** Values of the settings of the query, as they are now. */
	get settings(): QueryContext["settings"] {
		const settings = this.#engine.settings.clone();
		changeSettings(settings, settingsOf(this.#owner.select));
		return settings;
	}

	/** Runs the query until it fails or somebody ends it. Always throws, unless the pipeline is paused before the query starts. */
	async #execute(attempt: Attempt): Promise<void> {
		this.#status = "Checking";
		await this.#waitForSources();
		this.#status = "Building";
		const { run, writer, header, positions } = await this.#build(attempt);
		const { context } = attempt;
		context.checkCancelled();
		const { settings } = context;
		const pauses = this.#mayPauseOnStart && settings.bool("pause_on_start");
		this.#mayPauseOnStart = false;
		if (pauses) {
			this.#wanted ??= "Paused";
			this.#validate();
			return;
		}
		attempt.checkpoints = keepStates(run, context, {
			text: context.text,
			flush: () => writer.flush(),
			patience: LAST_TIME,
		});
		const protect = settings.bool("deduplicate_view_replay");
		const source = run.sources[0];
		if (
			protect &&
			(!this.#owner.hasInner ||
				!attempt.checkpoints ||
				run.sources.length !== 1 ||
				!(source instanceof StreamSource) ||
				settings.string("idempotent_id"))
		) {
			throw new DbError(
				"BAD_ARGUMENTS",
				"deduplicate_view_replay requires a checkpointed view with one native stream source, an internal target and no idempotent_id",
			);
		}
		if (this.#points) run.restartAt(this.#points);
		for (const [i, source] of run.sources.entries()) if (this.#leftOut[i]?.length) source.leaveOut(this.#leftOut[i]!);
		await run.open();
		this.#points = undefined;
		const { traffic } = this;
		const { readRows, readBytes } = traffic;
		const countRead = (): void => {
			traffic.readRows = readRows + context.progress.readRows;
			traffic.readBytes = readBytes + context.progress.readBytes;
		};
		run.follow({
			idle() {
				countRead();
				return writer.idle();
			},
		});
		// A fresh subscription starts at the current end of each stream. Record that
		// boundary before accepting writes, or a restart can skip the first records.
		if (this.#validation && attempt.checkpoints && run.sources.length > 0) {
			attempt.checkpoints.checkpointOnStart(() => this.#validate());
			run.follow({ complete: () => this.#validate() });
		} else this.#validate();
		this.#status = "Executing";
		attempt.startTime = Date.now();
		let lastBoundary = "";
		let ordinal = 0;
		for await (const chunk of run) {
			countRead();
			if (chunk.rows === 0) continue;
			const columns = positions.map((from, i) => {
				return castColumn(chunk.columns[from]!.full(), run.header[from]!.type, header[i]!.type, context);
			});
			const written = chunk.with(columns);
			if (protect) {
				// An equal aggregate at a different input position is a legitimate new update.
				// Include the exact projected data before insert defaults such as _tp_time are added.
				const boundary = `${this.#queryId}:${attempt.checkpoints!.facts.epoch}:${source!.position}`;
				if (lastBoundary !== boundary) {
					lastBoundary = boundary;
					ordinal = 0;
				}
				const block = new Block(
					header.map((item, i) => ({ ...item, column: columns[i]! })),
					written.rows,
				);
				const bytes = encodeRecord({ operation: operations.insert, idempotentKey: "", schemaVersion: 0, block });
				const hash = Array.from(digest(sha256, bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");
				context.viewBlockId = `${boundary}:${ordinal++}:${hash}`;
			}
			await writer.write(written);
			traffic.writtenRows += written.rows;
			traffic.writtenBytes += written.byteSize;
		}
		context.checkCancelled();
		if (run.isComplete)
			throw new DbError("PIPELINE_FINISHED_EARLY", "The LIMIT of the query is reached, so there are no more rows to come");
		throw new DbError(
			"PIPELINE_FINISHED_EARLY",
			"Streaming Pipeline finished early. This usually happens when joined tables are empty and the streaming pipeline exists",
		);
	}

	#validate(): void {
		this.#validation?.resolve();
		this.#validation = undefined;
	}

	async #waitForSources(): Promise<void> {
		for (let wait = FIRST_CHECK; ; wait = Math.min(wait * 2, LONGEST_CHECK)) {
			try {
				await this.#owner.checkSources(this.#newContext());
				return;
			} catch (error) {
				if (this.#validation) throw error;
				if (wait === LONGEST_CHECK) this.#log("error", `The dependencies are not ready yet: ${toDbError(error).message}`);
			}
			await this.#sleep(wait);
			if (this.#wanted !== undefined || !this.#isActive) throw stopped();
		}
	}

	/** Analyzes the query. The tree is a copy. */
	async #interpret(context: QueryContext, select: SelectUnion): Promise<{ query: SelectUnion; interpreter: QueryInterpreter }> {
		const query = cloneNode(select);
		context.text = formatNode(withoutSettings(query));
		prepareStatement(query, context);
		const interpreter = await interpretQuery(query, context);
		if (interpreter.facts.streaming) return { query, interpreter };
		throw new DbError("INCORRECT_QUERY", "Materialized view doesn't support historical select query");
	}

	async #build(attempt: Attempt): Promise<{ run: PlanRun; writer: TableWriter; header: NameAndType[]; positions: number[] }> {
		const { context, life } = attempt;
		const { settings } = context;
		settings.set("insert_max_tries", "100");
		const { select } = this.#owner;
		const interval = this.settings.number("checkpoint_interval");
		const { checkpoints } = this.#engine;
		let mode = "normal";
		if (interval >= 0) mode = checkpoints.hasStates(this.#queryId) ? "recover" : "subscribe";
		if (mode === "recover") settings.set("throw_if_sequence_has_hole", "1");
		settings.set("exec_mode", mode);
		const { query, interpreter } = await this.#interpret(context, select);
		attempt.isConsistentWithoutCheckpoint = interpreter.isConsistentWithoutCheckpoint;
		await life.start(query);
		const target = this.#owner.target();
		context.use(target);
		const { header, positions } = this.#match(interpreter.header, target);
		context.insertTable = { id: target.id, columns: header.map(({ name }) => name) };
		const run = await startPlan(await interpreter.plan(), context);
		attempt.run = run;
		setPipelineCounts(context, () => run.counts);
		const writer = await TableWriter.open(target, header, context, { streaming: true });
		attempt.writer = writer;
		return { run, writer, header, positions };
	}

	/** Which columns of the query go into which ones of the target. */
	#match(columns: readonly NameAndType[], target: Table): { header: NameAndType[]; positions: number[] } {
		const { physical } = target.metadata.columns;
		const isTaken = ({ name }: ColumnDescription): boolean => name !== "_tp_sn" || !target.features.streaming;
		const header: NameAndType[] = [];
		const positions: number[] = [];
		for (const [i, { name }] of columns.entries()) {
			const column = physical.find((one) => one.name === name);
			if (!column) {
				const where = `${this.#owner.hasInner ? "inner" : "target"} table '${nameOf(target.id)}'`;
				this.#log("warning", `Column '${name}' in select output is not found in ${where}, will be skipped`);
			} else if (isTaken(column) && !header.some((one) => one.name === name)) {
				header.push({ name, type: column.type });
				positions.push(i);
			}
		}
		if (header.length > 0) return { header, positions };
		const list = (names: readonly { readonly name: string }[]): string => names.map(({ name }) => name).join(", ");
		throw new DbError(
			"INCORRECT_QUERY",
			`No matching columns found between select outputs and target table '${nameOf(target.id)}', select output: [${list(columns)}], target header: [${list(physical)}]`,
		);
	}

	/** Builds a query without running it. Throws if that is not possible. */
	async describe(select: SelectUnion): Promise<QueryShape> {
		const context = this.#newContext();
		context.begin();
		try {
			const { interpreter } = await this.#interpret(context, select);
			this.#match(interpreter.header, this.#owner.target());
			const run = await startPlan(await interpreter.plan(), context);
			const { statefulNames } = run;
			run.close();
			return { header: interpreter.header, statefulNames, isConsistentWithoutCheckpoint: interpreter.isConsistentWithoutCheckpoint };
		} finally {
			context.finish();
		}
	}

	/**
	 * Finds out where the query can go on, so that rows are neither lost nor written twice.
	 * With the policy `strict` an error of the query leads back to the last checkpoint, and the rows since then are written again.
	 */
	async #prepareRestart({ run, writer }: Attempt, error: DbError): Promise<void> {
		if (!run || !writer || this.#status !== "Executing" || isPermanent(error.codeName)) return;
		const isStrict = this.settings.string("recovery_policy") === "strict";
		if (isStrict && !isPassing(error.codeName)) return;
		const skips = !isStrict && isPoison(error.codeName) && run.hasFailedWithRows;
		this.#hasSkipped = skips;
		if (skips) await this.#letters.add(run, error, this.settings);
		const points = run.restartPoints(skips);
		if (points) {
			try {
				await writer.flush();
				this.#points = points;
			} catch (failure) {
				this.#log("warning", `The last rows could not be written: ${toDbError(failure).message}`);
			}
		}
		if (!skips || this.#points) return;
		// The query goes on from the last checkpoint, and leaves out only what it has failed with.
		const blamed = new Set(run.blamedSources);
		for (const [i, source] of run.sources.entries()) {
			const { processed, saved } = source.facts;
			const ranges = (this.#leftOut[i] ?? []).filter(({ end }) => end > saved);
			if (blamed.has(source) && processed.start >= 0) ranges.push(processed);
			this.#leftOut[i] = ranges;
		}
	}

	async #recover(error: DbError, { run, isConsistentWithoutCheckpoint }: Attempt): Promise<void> {
		const { codeName } = error;
		const retries = this.#retries++;
		if (codeName === "QUERY_WAS_CANCELLED") {
			// Somebody has ended the query itself, or the engine stops.
			this.#status = "None";
			this.#isActive = false;
			this.#fail(error);
			return;
		}
		this.#error = error;
		this.#errorTime = Date.now();
		this.#status = "AutoRecovering";
		if (this.#validation) {
			this.#status = "Error";
			this.#fail(error);
			return;
		}
		this.#log("error", `Background runtime error: ${error.display()}`);
		if (run?.isComplete) {
			this.#status = "Error";
			return;
		}
		const { checkpoints } = this.#engine;
		if (codeName === "CHECKPOINT_DOESNT_EXIST") {
			this.#log("warning", "Re-subscribe pipeline since the checkpoint doesn't exist");
			checkpoints.remove(this.#queryId);
			return;
		}
		if (isPermanent(codeName)) {
			if (codeName === "RECOVER_CHECKPOINT_FAILED" && isConsistentWithoutCheckpoint) {
				this.#log("warning", "Re-subscribe pipeline after removing the invalid checkpoint");
				checkpoints.remove(this.#queryId);
			} else this.#status = "Error";
			return;
		}
		const { settings } = this;
		if (isPassing(codeName) || settings.string("recovery_policy") === "strict") {
			await this.#sleep(backoff(retries));
			return;
		}
		if (this.#hasSkipped) {
			this.#sameErrors = { codeName: "", count: 0 };
			return;
		}
		if (this.#sameErrors.codeName !== codeName) this.#sameErrors = { codeName, count: 0 };
		const count = ++this.#sameErrors.count;
		const most = settings.number("recovery_retry_for_same_error");
		if (count > 1 && count >= most) {
			this.#log(
				"error",
				`Cannot recover pipeline, The same error '${codeName}' has occurred more than ${most} times in a row. Need recover/recreate manually`,
			);
			this.#status = "Error";
			return;
		}
		await this.#sleep(backoff(count));
	}

	/** Tells whoever waits for a new view that it cannot be made. */
	#fail(error: DbError): void {
		this.#validation?.reject(error);
		this.#validation = undefined;
	}

	/** Ends the running query, with a last checkpoint if there can be one, and goes on with another status. */
	async #interrupt(status: PipelineStatus): Promise<void> {
		if (!this.#isActive) throw stopped();
		const attempt = this.#attempt;
		if (!attempt) {
			this.#status = status;
			this.#wake?.();
			return;
		}
		this.#wanted = status;
		const error = stopped();
		if (this.#status === "Executing" && attempt.checkpoints) {
			try {
				await attempt.checkpoints.saveAndStop(error, STOP_TIME);
			} catch (failure) {
				this.#wanted = undefined;
				throw failure;
			}
		} else {
			attempt.context.abort.abort(error);
			this.#wake?.();
		}
		await attempt.ended;
	}

	async pause(): Promise<void> {
		if (this.#status !== "Paused") await this.#interrupt("Paused");
	}

	resume(): void {
		if (this.#status !== "Paused") return;
		this.#status = "Resuming";
		this.#wake?.();
	}

	/** Starts again after {@link stop}, or from the last checkpoint after an error that needed somebody to look at it. */
	async recover(): Promise<void> {
		if (this.#isActive && this.#status !== "Error") {
			throw new DbError("TIMEOUT_EXCEEDED", `Materialized view ${nameOf(this.#owner.id)} is still active`);
		}
		this.#retries = 0;
		this.#leftOut = [];
		if (!this.#isActive) this.#start("Recovering");
		else {
			this.#status = "Recovering";
			this.#wake?.();
		}
	}

	/** Runs the query that the view has now in the place of the one before. */
	async restart(): Promise<void> {
		if (this.#isActive && this.#status !== "Paused" && this.#status !== "Error") await this.#interrupt("Initializing");
	}

	/** Takes over settings that count for a running query too. */
	configure(): void {
		this.#attempt?.checkpoints?.setInterval(this.settings.number("checkpoint_interval"));
	}

	/** Ends the query at once, for {@link recover} to go on from the last checkpoint. */
	async abort(): Promise<void> {
		await this.stop();
		this.#status = "Error";
	}

	/** Ends the query at once. */
	async stop(): Promise<void> {
		this.#isActive = false;
		this.#fail(stopped());
		this.#attempt?.context.abort.abort(stopped());
		this.#wake?.();
		await this.#working;
		this.#status = "None";
	}
}

function settingsOf({ queries }: SelectUnion): readonly SettingChange[] {
	const last = queries.at(-1);
	return (last?.kind === "select" ? last.settings : undefined) ?? [];
}

function withoutSettings(select: SelectUnion): SelectUnion {
	const query = cloneNode(select);
	const last = query.queries.at(-1);
	if (last?.kind === "select") delete last.settings;
	return query;
}
