import { DbError, toDbError } from "../common/errors.ts";
import { type Engine, QueryContext, Session } from "../interpreter/context.ts";
import { parseValue } from "../interpreter/convert-value.ts";
import { executeQuery } from "../interpreter/execute.ts";
import { quoteString } from "../parser/index.ts";
import { DefinitionStore, latest } from "../storage/definition-store.ts";
import { logStates, type ObjectState } from "../storage/system/introspection.ts";
import { SystemLog } from "../storage/system/system-log.ts";
import { nameOf, type TableId } from "../storage/table.ts";
import { types } from "../types/index.ts";
import { type Alert, type AlertDefinition, parseAlert } from "./definition.ts";
import { type AlertFacts, AlertPipeline, type Positions } from "./pipeline.ts";
import { sourceOf } from "./query.ts";
import { AlertTable } from "./table.ts";

/** Milliseconds between two looks at the states of the alerts. */
const LOG_INTERVAL = 5000;

/** What the log of states says about an alert. */
function* statesOf({ status, error, trigger, positions, throttleTime }: AlertFacts): Generator<ObjectState, void> {
	const state = (name: string, value?: number, text?: string): ObjectState => {
		return { dimension: "alert", name, ...(value !== undefined && { value }), ...(text !== undefined && { text }) };
	};
	yield state("status", 0, status);
	if (error) yield state("last_error_message", error.time, error.message);
	if (positions.size > 0) {
		const list = Array.from(positions, ([shard, sn]) => `${shard}: ${sn}`).join(", ");
		yield state("processed_sn", 0, `{${list}}`);
	}
	if (trigger) {
		yield state("last_trigger_ts", trigger.time);
		yield state("last_trigger_rows", trigger.rows);
	}
	if (throttleTime !== undefined) yield state("last_throttled_ts", throttleTime);
}

/** The alerts of an engine: queries that never end, and call a function with what they find. */
export class Alerts {
	readonly #engine: Engine;
	readonly #store: DefinitionStore<AlertDefinition>;
	readonly #positions: SystemLog;
	/** By uuid. */
	readonly #tables = new Map<string, AlertTable>();
	#stopLog: (() => void) | undefined;

	constructor(engine: Engine) {
		this.#engine = engine;
		this.#store = new DefinitionStore(engine.files, "alerts");
		this.#positions = new SystemLog(engine, "alert_ckpt_log", 1000);
	}

	/** Sorted by database and name. */
	get all(): Alert[] {
		return this.#store.all;
	}

	find(id: TableId): Alert | undefined {
		return this.#store.find(id);
	}

	/** What has become of an alert so far. */
	factsOf(id: TableId): AlertFacts | undefined {
		return this.#tables.get(this.#store.find(id)?.uuid ?? "")?.pipeline.facts;
	}

	/** Runs all alerts that were there when the engine was stopped. */
	start(): void {
		for (const alert of this.#store.all) {
			if (this.#engine.catalog.database(alert.database)) this.#run(alert, false);
			else this.#engine.log("error", "Alerts", `The database of the alert ${nameOf(alert)} is not there`);
		}
	}

	/** Ends all queries. They go on from where they were at the next start. */
	async stop(): Promise<void> {
		this.#stopLog?.();
		this.#stopLog = undefined;
		await Promise.all(Array.from(this.#tables.values(), (table) => table.shutdown()));
	}

	/** Makes an alert, or puts another one in its place, which begins with the rows that come from now on. */
	async put(id: TableId, definition: AlertDefinition, user: string): Promise<void> {
		const old = this.#store.find(id);
		if (old) await this.#end(old);
		else if (this.#engine.catalog.find(id)) {
			const reason = `error_code=57 error_message=StorageAlert ${nameOf(id)} already exists.`;
			throw new DbError("CANNOT_CREATE_ALERT", `Failed to create alert ${id.name} in ${id.database}: ${reason}`);
		}
		this.#run(this.#store.put(id, definition, user), true);
	}

	async remove(alert: Alert): Promise<void> {
		this.#store.remove(alert);
		await this.#end(alert);
	}

	#run(alert: Alert, isNew: boolean): void {
		const { catalog } = this.#engine;
		const { database, name, uuid } = alert;
		const id = { database, name, uuid };
		const pipeline = new AlertPipeline(this.#engine, alert, {
			isNew,
			save: (positions) => this.#save(uuid, positions),
		});
		const table = new AlertTable(id, pipeline, async () => {
			if (this.#store.isLatest(alert)) await this.remove(alert);
		});
		this.#tables.set(uuid, table);
		catalog.getDatabase(database).changes!.add(table);
		catalog.dependencies.set(id, [sourceOf(parseAlert(latest(alert).definition).select)]);
		pipeline.start();
		this.#stopLog ??= this.#logLater();
	}

	/** Ends the query of an alert, and forgets how far it has come. */
	async #end({ database, name, uuid }: Alert): Promise<void> {
		const { catalog } = this.#engine;
		const table = this.#tables.get(uuid);
		if (!table) return;
		this.#tables.delete(uuid);
		await table.shutdown();
		catalog.dependencies.remove(table.id);
		catalog.database(database)?.changes?.remove(name);
		await executeQuery(
			`DELETE FROM system.alert_ckpt_log WHERE uuid = ${quoteString(uuid)}`,
			new QueryContext(new Session(this.#engine), { internal: true }),
		);
	}

	async #save(uuid: string, positions: Positions): Promise<void> {
		const id = parseValue(uuid, types.uuid);
		for (const [shard, sn] of positions) {
			this.#positions.add({ uuid: id, shard: BigInt(shard), sn: BigInt(sn), _tp_time: BigInt(Date.now()) });
		}
		try {
			await this.#positions.flush();
		} catch (error) {
			this.#engine.log("error", "Alerts", `Failed to save checkpoint for alert, error=${toDbError(error).message}`);
		}
	}

	/** Writes down the states of all alerts from time to time, as long as there are any. */
	#logLater(): () => void {
		const work = (): void => {
			this.#stopLog = this.#tables.size > 0 ? this.#logLater() : undefined;
			for (const { id, pipeline } of this.#tables.values()) logStates(this.#engine, { ...id, uuid: id.uuid! }, statesOf(pipeline.facts));
		};
		return this.#engine.background.schedule(work, LOG_INTERVAL, "states of alerts");
	}
}
