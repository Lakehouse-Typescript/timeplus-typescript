import type { Value } from "../columns/index.ts";
import { now, QueryContext, Session } from "../interpreter/context.ts";
import { executeQuery } from "../interpreter/execute.ts";
import { ExternalStream } from "../storage/external/stream.ts";
import { MaterializedViewTable } from "../storage/matview/table.ts";
import { StreamTable } from "../storage/stream/table.ts";
import type { Table } from "../storage/table.ts";
import { viewQueryId } from "../streaming/checkpoints/index.ts";
import type { Configuration } from "./config/node.ts";
import type { ServerCore } from "./core.ts";
import type { HttpHandler } from "./http/exchange.ts";

/** What the server measures, in the text format of Prometheus. */

type Kind = "counter" | "gauge";

const viewStatuses: Readonly<Record<string, number>> = {
	None: 100,
	Initializing: 0,
	Checking: 1,
	Building: 2,
	Executing: 3,
	Error: 4,
	Paused: 6,
	AutoRecovering: 10,
	Resuming: 11,
	Recovering: 12,
};

const dictionaryStatuses = [
	"NOT_LOADED",
	"LOADED",
	"FAILED",
	"LOADING",
	"FAILED_AND_RELOADING",
	"LOADED_AND_RELOADING",
	"NOT_EXIST",
] as const;

class MetricsText {
	#text = "";

	toString(): string {
		return this.#text;
	}

	describe(name: string, kind: Kind, help?: string): void {
		if (help !== undefined) this.#text += `# HELP ${name} ${help.replaceAll("\n", " ")}\n`;
		this.#text += `# TYPE ${name} ${kind}\n`;
	}

	/** One value, with labels such as `{id="x"}`. */
	add(name: string, value: string | number | bigint, labels = ""): void {
		this.#text += `${name}${labels} ${value}\n`;
	}

	/** A value with all that there is to say about it. */
	single(name: string, kind: Kind, help: string | undefined, value: string | number | bigint, labels = ""): void {
		this.describe(name, kind, help);
		this.add(name, value, labels);
	}
}

const labelsOf = (labels: Readonly<Record<string, string>>): string =>
	`{${Object.entries(labels)
		.map(([name, value]) => `${name}="${value}"`)
		.join(", ")}}`;

/** Names may have only letters, digits, `_` and `:`, and start with a letter. */
const metricName = (name: string): string => name.replace(/[^a-zA-Z0-9_:]/g, "_").replace(/^[^a-zA-Z]*/, "");

/** Collects the metrics for one request. */
class MetricsWriter {
	readonly #text = new MetricsText();
	readonly #context: QueryContext;

	constructor(context: QueryContext) {
		this.#context = context;
	}

	toString(): string {
		return this.#text.toString();
	}

	async #rows(sql: string): Promise<Value[][]> {
		const { session, settings } = this.#context;
		const { rows } = await executeQuery(sql, new QueryContext(session, { settings: settings.clone(), internal: true }));
		const found: Value[][] = [];
		for await (const chunk of rows ?? []) {
			for (let row = 0; row < chunk.rows; row++) found.push(chunk.columns.map((column) => column.get(row)));
		}
		return found;
	}

	async #numbers(prefix: string, table: string, column: string, kind: Kind, mayBeZero = ""): Promise<void> {
		for (const [name, value, help] of await this.#rows(`SELECT ${column}, value, description FROM system.${table}${mayBeZero}`)) {
			const known = metricName(name as string);
			if (known !== "") this.#text.single(prefix + known, kind, help as string, String(value));
		}
	}

	events(): Promise<void> {
		return this.#numbers("ProtonProfileEvents_", "events", "event", "counter", " SETTINGS system_events_show_zero_values = 1");
	}

	metrics(): Promise<void> {
		return this.#numbers("ProtonMetrics_", "metrics", "metric", "gauge");
	}

	measures(): Promise<void> {
		return this.#numbers("ProtonAsyncMetrics_", "asynchronous_metrics", "metric", "gauge");
	}

	/** The states of all dictionaries that somebody has asked for. */
	async states(): Promise<void> {
		const name = "ProtonStatusInfo_DictionaryStatus";
		this.#text.describe(name, "gauge", '"Dictionary Status."');
		for (const [uuid, status] of await this.#rows("SELECT to_string(uuid), to_string(status) FROM system.dictionaries")) {
			if (status === "NOT_LOADED") continue;
			for (const known of dictionaryStatuses) this.#text.add(name, known === status ? 1 : 0, `{${name}="${known}",name="${uuid}"}`);
		}
	}

	*#tables<T extends Table>(kind: abstract new (...args: never[]) => T): Generator<T, void> {
		for (const database of this.#context.catalog.databases()) {
			for (const name of database.tableNames()) {
				const table = database.table(name);
				if (table instanceof kind) yield table;
			}
		}
	}

	externalStreams(): void {
		for (const { id, traffic } of this.#tables(ExternalStream)) {
			const values = {
				MessagesByRow: 0,
				MessagesBySize: 0,
				ReadBytes: traffic.readBytes,
				ReadFailed: traffic.readFailed,
				ReadRows: traffic.readRows,
				WrittenBytes: traffic.writtenBytes,
				WrittenFailed: traffic.writtenFailed,
				WrittenRows: traffic.writtenRows,
			};
			const labels = labelsOf({ database: id.database, name: id.name });
			for (const [name, value] of Object.entries(values)) {
				this.#text.single(`ProtonExternalStream_${name}`, "counter", undefined, value, labels);
			}
		}
	}

	materializedViews(): void {
		for (const { id, pipeline, inner } of this.#tables(MaterializedViewTable)) {
			const { status, retries, checkpoint } = pipeline.facts;
			const labels = labelsOf({ database: id.database, name: id.name, id: viewQueryId(id) });
			const add = (name: string, kind: Kind, help: string, value: number): void =>
				this.#text.single(`ProtonMaterializedView_${name}`, kind, help, value, labels);
			const statuses = "0 - Unknown, 1 - CheckingDependencies, 2 - BuildingPipeline, 3 - ExecutingPipeline, 4 - Error";
			add("QueryStatus", "gauge", `Background query status, ${statuses}`, viewStatuses[status] ?? 0);
			add("QueryRecovery", "counter", "Number of times the background query has recovered", retries);
			add("QueryNode", "gauge", "Node the background query is running on", 1);
			add("CheckpointDiskUsage", "gauge", "Disk usage of the background query checkpoint", checkpoint?.size ?? 0);
			const size = inner instanceof StreamTable ? inner.totalBytes() : 0;
			add("StorageSize", "gauge", "Disk usage of the inner storage of the materialized view", size);
		}
	}

	alerts(): void {
		for (const alert of this.#context.engine.alerts.all) {
			const { triggers, throttles, errors } = this.#context.engine.alerts.factsOf(alert) ?? {};
			const labels = labelsOf({ id: "", database: alert.database, name: alert.name });
			const add = (name: string, help: string, value = 0): void => this.#text.single(`ProtonAlert_${name}`, "counter", help, value, labels);
			add("TriggerCount", "Number of times the alert has been triggered", triggers);
			add("ThrottleCount", "Number of times the alert has been throttled", throttles);
			add("ErrorCount", "Number of times error has happened", errors);
		}
	}

	queries(): void {
		const views = new Map(Array.from(this.#tables(MaterializedViewTable), ({ id }) => [viewQueryId(id), `${id.database}.${id.name}`]));
		for (const { queryId, progress, queryStart } of this.#context.engine.queries.values()) {
			const labels = labelsOf({ id: queryId, materialized_view: views.get(queryId) ?? "" });
			const add = (name: string, kind: Kind, help: string, value: number | bigint): void =>
				this.#text.single(`ProtonQueryInfo_${name}`, kind, help, value, labels);
			add("ScanEvents", "counter", "Total number of events the query has scanned", progress.readRows);
			add("ScanBytes", "counter", "Total bytes the query has scanned", progress.readBytes);
			add("OutputEvents", "counter", "Total number of events the query has outputted", progress.writtenRows);
			add("OutputBytes", "counter", "Total bytes the query has outputted", progress.writtenBytes);
			add("MemoryUsageBytes", "gauge", "Size of memory the query has consumed", 0);
			add("PeakMemoryUsageBytes", "gauge", "Peak size of memory the query has consumed", 0);
			add("ElapsedMicroseconds", "counter", "Total time the query has been running", (now() - queryStart) / 1000n);
		}
	}
}

/** Answers with all metrics that the configuration does not switch off below `path`. */
export function metricsHandler(core: ServerCore, config: Configuration, path: string): HttpHandler {
	const parts = {
		events: "events",
		metrics: "metrics",
		asynchronous_metrics: "measures",
		status_info: "states",
		external_stream: "externalStreams",
		materialized_view: "materializedViews",
		query_info: "queries",
		alert: "alerts",
	} as const;
	const wanted = Object.entries(parts).flatMap(([key, part]) => (config.bool(`${path}.${key}`, true) ? [part] : []));
	return async ({ response }) => {
		response.announceKeepAlive();
		response.set("Content-Type", "text/plain; version=0.0.4; charset=UTF-8");
		const context = new QueryContext(new Session(core.engine, "", { interface: "background" }), { internal: true });
		const writer = new MetricsWriter(context);
		for (const part of wanted) await writer[part]();
		response.summary = () => '{"read_rows":"0","read_bytes":"0","written_rows":"0","written_bytes":"0","total_rows_to_read":"0"}';
		response.end(Buffer.from(writer.toString(), "latin1"));
	};
}
