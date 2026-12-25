import type { Column } from "../columns/index.ts";
import type { NameAndType } from "../common/block.ts";
import { DbError, toDbError } from "../common/errors.ts";
import { ActionsDag } from "../interpreter/actions.ts";
import { castColumn, castFunction } from "../interpreter/cast.ts";
import { type Engine, QueryContext, Session } from "../interpreter/context.ts";
import { executeQuery } from "../interpreter/execute.ts";
import { QueryLife } from "../interpreter/query-life.ts";
import { startPlan } from "../interpreter/run-query.ts";
import type { CreateAlertQuery } from "../parser/ast.ts";
import { quoteString } from "../parser/index.ts";
import type { Chunk } from "../processors/chunk.ts";
import type { PlanStep } from "../processors/plan.ts";
import type { PlanRun } from "../processors/run.ts";
import { ExpressionStep } from "../processors/steps/index.ts";
import { latest } from "../storage/definition-store.ts";
import { millisecondsOf } from "../tasks/definition.ts";
import { type DataType, types } from "../types/index.ts";
import { FunctionCaller } from "./call.ts";
import { type Alert, parseAlert } from "./definition.ts";
import { Batches, Throttle } from "./gates.ts";
import { interpretAlert, sourceOf } from "./query.ts";

/** Seconds between a failure and the next try: at least the first one, at most the second. */
const PAUSE = [1, 2] as const;

/** The last record that an alert has dealt with, by the number of the source, which is that of the shard for a stream. */
export type Positions = ReadonlyMap<number, number>;

export interface AlertFacts {
	readonly status: "unknown" | "initializing" | "normal" | "stopped";
	/** Times are in milliseconds since 1970. */
	readonly error?: { readonly time: number; readonly message: string };
	readonly trigger?: { readonly time: number; readonly rows: number };
	readonly throttleTime?: number;
	readonly positions: Positions;
	/** How often each of these has happened. */
	readonly triggers: number;
	readonly throttles: number;
	readonly errors: number;
}

/** Keeps the positions of an alert for the next start of the engine. */
type SavePositions = (positions: Positions) => Promise<void>;

/** Throws if values of a column cannot become those of an argument. */
function checkConversion(name: string, column: Column, from: DataType, to: DataType, context: QueryContext): void {
	try {
		castColumn(column, from, to, context);
	} catch (error) {
		throw toDbError(error).addMessage(`while converting source column ${name} to destination column ${name}`);
	}
}

/** Runs the query of an alert as long as the alert is there, and calls its function with what comes out. */
export class AlertPipeline {
	readonly alert: Alert;
	readonly #engine: Engine;
	readonly #query: CreateAlertQuery;
	readonly #save: SavePositions;
	#facts: AlertFacts = { status: "unknown", positions: new Map(), triggers: 0, throttles: 0, errors: 0 };
	/** Read before the first run, unless the alert is new. */
	#knowsPositions: boolean;
	#isStopped = false;
	#context: QueryContext | undefined;
	/** Ends a pause. */
	#wake: (() => void) | undefined;
	#working: Promise<void> = Promise.resolve();

	constructor(engine: Engine, alert: Alert, options: { readonly isNew: boolean; readonly save: SavePositions }) {
		this.#engine = engine;
		this.alert = alert;
		this.#query = parseAlert(latest(alert).definition);
		this.#knowsPositions = options.isNew;
		this.#save = options.save;
	}

	get facts(): AlertFacts {
		return this.#facts;
	}

	start(): void {
		this.#working = this.#work();
	}

	/** Ends the query, and waits until nothing of it runs any more. */
	async stop(): Promise<void> {
		this.#isStopped = true;
		this.#context?.abort.abort();
		this.#wake?.();
		await this.#working;
	}

	#change(change: Partial<AlertFacts>): void {
		this.#facts = { ...this.#facts, ...change };
	}

	#log(level: "information" | "warning" | "error", message: string): void {
		this.#engine.log(level, `StorageAlert#${this.alert.name}`, message);
	}

	async #work(): Promise<void> {
		while (!this.#isStopped) {
			this.#change({ status: "initializing" });
			const context = new QueryContext(new Session(this.#engine, "", { interface: "background" }), {
				queryId: `.alert-${this.alert.uuid}`,
			});
			this.#context = context;
			const life = new QueryLife(context);
			let error: DbError | undefined;
			try {
				await this.#run(context, life);
			} catch (thrown) {
				error = toDbError(thrown);
			}
			life.end(error);
			if (this.#isStopped || !error) break;
			await this.#pause(error);
		}
		this.#change({ status: "stopped" });
		this.#log("information", "Alert stopped");
	}

	async #pause(error: DbError): Promise<void> {
		const what = this.#facts.status === "normal" ? "execute" : "build";
		const { message } = error.addMessage(`Failed to ${what} query pipeline`);
		this.#change({ status: "initializing", error: { time: Date.now(), message }, errors: this.#facts.errors + 1 });
		const seconds = Math.random() < 0.5 ? PAUSE[0] : PAUSE[1];
		this.#log("error", `Encountered error, wait for ${seconds} seconds to restart pipeline, error=${message}`);
		await new Promise<void>((resolve) => {
			const timer = setTimeout(resolve, seconds * 1000);
			this.#wake = () => {
				clearTimeout(timer);
				resolve();
			};
		});
		this.#wake = undefined;
	}

	async #run(context: QueryContext, life: QueryLife): Promise<void> {
		const { batch, limit, functionName, select } = this.#query;
		context.catalog.get(sourceOf(select));
		const caller = new FunctionCaller(functionName, context);
		const { statement, interpreter } = await interpretAlert(select, context);
		await life.start(statement);
		const run = await startPlan(this.#match(await interpreter.plan(), caller, context), context);
		try {
			await this.#recover(run);
			context.checkCancelled();
			this.#change({ status: "normal" });
			const start = Date.now();
			const batches = batch && new Batches(Number(batch.size), millisecondsOf(batch.timeout), start);
			const throttle = limit && new Throttle(Number(limit.count), millisecondsOf(limit.interval), start);
			const call = async (chunk: Chunk | undefined): Promise<void> => {
				if (!chunk) return;
				const time = Date.now();
				if (throttle && !throttle.mayPass(time)) this.#change({ throttleTime: time, throttles: this.#facts.throttles + 1 });
				else {
					await caller.call(run.header, chunk);
					context.progress.writtenRows += chunk.rows;
					context.progress.writtenBytes += chunk.byteSize;
					this.#change({ trigger: { time: Date.now(), rows: chunk.rows }, triggers: this.#facts.triggers + 1 });
				}
				await this.#remember(run);
			};
			if (batches) run.follow({ idle: () => call(batches.pass(undefined, Date.now())) });
			for await (const chunk of run) if (chunk.rows > 0) await call(batches ? batches.pass(chunk, Date.now()) : chunk);
			context.checkCancelled();
			await call(batches?.rest());
		} finally {
			run.close();
		}
	}

	/** Leaves only the columns that are arguments of the function, with their types. */
	#match(step: PlanStep, { name: functionName, header }: FunctionCaller, context: QueryContext): PlanStep {
		const wanted: NameAndType[] = [];
		for (const { name, type, constant } of step.header) {
			const argument = header.find((one) => one.name === name);
			if (argument) {
				checkConversion(name, constant ?? type.createColumn(), type, argument.type, context);
				wanted.push(argument);
			} else {
				const message = `Column '${name}' in select output was not found in udf '${functionName}' arguments, will be skipped`;
				this.#log("warning", message);
			}
		}
		if (wanted.length === 0) {
			const list = (columns: readonly NameAndType[]): string => columns.map(({ name }) => name).join(", ");
			const columns = `select output: [${list(step.header)}], udf arguments: [${list(header)}]`;
			const message = `No matching columns found between select outputs and udf '${functionName}' arguments, ${columns}`;
			throw new DbError("INCORRECT_QUERY", message);
		}
		return new ExpressionStep(step, ActionsDag.converting(context, step.header, wanted, "name", castFunction(), types.string));
	}

	/** Goes on after the last records that the function was called for. */
	async #recover(run: PlanRun): Promise<void> {
		if (!this.#knowsPositions) {
			this.#change({ positions: await this.#readPositions() });
			this.#knowsPositions = true;
		}
		const { positions } = this.#facts;
		if (positions.size === 0) return;
		run.restartAt(run.sources.map((source, i) => (positions.get(i) ?? source.position) + 1));
		const list = Array.from(positions, ([shard, sn]) => `${shard}: ${sn}`).join(", ");
		this.#log("information", `Recovered checkpoint, sn={${list}}`);
	}

	async #readPositions(): Promise<Positions> {
		const positions = new Map<number, number>();
		const sql = `SELECT shard, sn FROM table(system.alert_ckpt_log) WHERE uuid = ${quoteString(this.alert.uuid)}`;
		const { rows } = await executeQuery(sql, new QueryContext(new Session(this.#engine), { internal: true }));
		for await (const { columns, rows: count } of rows!) {
			const numberAt = (column: number, row: number): number => Number(columns[column]!.get(row) as bigint);
			for (let row = 0; row < count; row++) positions.set(numberAt(0, row), numberAt(1, row));
		}
		return positions;
	}

	async #remember(run: PlanRun): Promise<void> {
		// Rows that are read already but not given yet count as not read.
		const points = run.restartPoints(true);
		const positions = new Map(this.#facts.positions);
		for (const [i, { facts, position }] of run.sources.entries()) {
			if (facts.processed.end >= 0) positions.set(i, points ? points[i]! - 1 : position);
		}
		if (positions.size === 0) return;
		this.#change({ positions });
		await this.#save(positions);
	}
}
