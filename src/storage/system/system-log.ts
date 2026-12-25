import type { Value } from "../../columns/index.ts";
import { type Engine, QueryContext, Session } from "../../interpreter/context.ts";
import { TableWriter } from "../../interpreter/table-writer.ts";
import { Chunk } from "../../processors/chunk.ts";
import type { Table } from "../table.ts";
import { makeSystemTable } from "./stored.ts";

export type LogRow = Record<string, Value>;

/** Collects rows for a table such as `system.part_log`, and writes them from time to time. */
export class SystemLog {
	readonly #engine: Engine;
	readonly #name: string;
	readonly #interval: number;
	#rows: LogRow[] = [];
	#isScheduled = false;
	/** The flush that runs, so that there is one at a time. */
	#flushing: Promise<void> = Promise.resolve();

	/** Rows wait at most `interval` milliseconds. */
	constructor(engine: Engine, name: string, interval: number) {
		this.#engine = engine;
		this.#name = name;
		this.#interval = interval;
	}

	get hasRows(): boolean {
		return this.#rows.length > 0;
	}

	/** Columns without a value get the default of their type. */
	add(row: LogRow): void {
		this.#rows.push(row);
		if (this.#isScheduled) return;
		this.#isScheduled = true;
		const flush = async (): Promise<void> => {
			this.#isScheduled = false;
			await this.flush();
		};
		this.#engine.background.schedule(flush, this.#interval, this.#name);
	}

	flush(): Promise<void> {
		const work = this.#flushing.then(() => this.#flush());
		this.#flushing = work.catch(() => {});
		return work;
	}

	/** The table, which is made again if somebody has dropped it. */
	#table(): Table {
		const { catalog } = this.#engine;
		const found = catalog.find({ database: "system", name: this.#name });
		if (found) return found;
		const table = makeSystemTable(this.#name, this.#engine);
		catalog.getDatabase("system").changes!.add(table);
		return table;
	}

	async #flush(): Promise<void> {
		const table = this.#table();
		const rows = this.#rows;
		if (rows.length === 0) return;
		this.#rows = [];
		const context = new QueryContext(new Session(this.#engine), { internal: true });
		const header = table.metadata.columns.ordinary.map(({ name, type }) => ({ name, type }));
		const columns = header.map(({ name, type }) => type.columnOf(rows.map((row) => row[name] ?? type.defaultValue())));
		const writer = await TableWriter.open(table, header, context);
		await writer.write(new Chunk(columns, rows.length));
		await writer.finish();
	}
}
