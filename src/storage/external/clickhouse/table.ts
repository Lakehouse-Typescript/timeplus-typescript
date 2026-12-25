import type { QueryContext } from "../../../interpreter/context.ts";
import { backQuoteIfNeeded } from "../../../parser/index.ts";
import type { PlanStep } from "../../../processors/plan.ts";
import { parseClickhouseType } from "../../../types/index.ts";
import { type Activity, noTraffic } from "../../activity.ts";
import { type ColumnDescription, ColumnsDescription } from "../../columns.ts";
import { pickColumns, readWithSources } from "../../rows-table.ts";
import type { ReadRequest, Sink } from "../../table.ts";
import { ExternalTable, type ExternalTableArguments, registerExternalTableType } from "../table.ts";
import { ClickHouseServer, placeOf } from "./server.ts";
import { ClickHouseSink } from "./sink.ts";
import { ClickHouseSource } from "./source.ts";

class ClickHouseTable extends ExternalTable {
	override readonly activity: Activity = { since: Date.now(), all: noTraffic() };
	readonly #server: ClickHouseServer;
	readonly #place: string;
	/** The types over there by the names of the columns. */
	#typeNames: ReadonlyMap<string, string> = new Map();

	private constructor(given: ExternalTableArguments) {
		super(given);
		const { settings, id } = given;
		this.#server = new ClickHouseServer(settings, given.context);
		this.#place = placeOf(settings.string("database"), settings.isChanged("table") ? settings.string("table") : id.name);
	}

	/** A new table needs a server that answers. */
	static async create(given: ExternalTableArguments): Promise<ClickHouseTable> {
		const table = new ClickHouseTable(given);
		if (!given.attach) await table.#server.check(table.#patience);
		return table;
	}

	get #patience(): number {
		return this.context.settings.number("connect_timeout") * 1000;
	}

	protected override async fetchColumns(): Promise<ColumnsDescription> {
		const columns: ColumnDescription[] = [];
		const typeNames = new Map<string, string>();
		for (const block of await this.#server.rowsOf(`DESCRIBE TABLE ${this.#place}`, this.#patience)) {
			const [names, types, comments] = ["name", "type", "comment"].map((name) => block.find(name)?.column);
			for (let row = 0; row < block.rows; row++) {
				const [name, type] = [names!.get(row) as string, types!.get(row) as string];
				columns.push({ name, type: parseClickhouseType(type), comment: (comments?.get(row) as string | undefined) ?? "" });
				typeNames.set(name, type);
			}
		}
		this.#typeNames = typeNames;
		return new ColumnsDescription(columns);
	}

	override read(request: ReadRequest): PlanStep {
		const { context, columns } = request;
		const header = pickColumns(this, columns);
		const query = `SELECT ${columns.map(backQuoteIfNeeded).join(", ")} FROM ${this.#place}`;
		const traffic = this.activity.all;
		const source = (): ClickHouseSource => new ClickHouseSource(this.#server, { header, query, context, traffic });
		return readWithSources(this, request, header, source, { processor: "ClickHouseSource" });
	}

	/** ClickHouse fills in the columns that nobody gives. */
	override leavesOutColumns(): boolean {
		return true;
	}

	override async write(context: QueryContext, names?: readonly string[]): Promise<Sink> {
		return new ClickHouseSink(this.#server, {
			header: pickColumns(this, names ?? this.metadata.columns.physical.map(({ name }) => name)),
			into: this.#place,
			types: { typeNames: this.#typeNames },
			settings: context.settings,
			traffic: this.activity.all,
			log: (level, message) => this.log(level, message),
		});
	}

	override shutdown(dropping?: boolean): void | Promise<void> {
		this.#server.close();
		return super.shutdown(dropping);
	}
}

registerExternalTableType("clickhouse", { create: (given) => ClickHouseTable.create(given) });
