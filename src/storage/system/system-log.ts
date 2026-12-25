import type { Value } from "../../columns/index.ts";
import { type Engine, QueryContext, Session } from "../../interpreter/context.ts";
import { executeQuery } from "../../interpreter/execute.ts";
import { TableWriter } from "../../interpreter/table-writer.ts";
import type { CreateQuery } from "../../parser/ast.ts";
import { backQuoteIfNeeded, formatNode, parseStatement } from "../../parser/index.ts";
import { Chunk } from "../../processors/chunk.ts";
import { parseType } from "../../types/index.ts";
import type { Table } from "../table.ts";
import { makeStored, makeSystemTable } from "./stored.ts";
import { cellValue, type SystemColumns, type TableMaker } from "./system-table.ts";

export type LogRow = Record<string, Value>;

const internalContext = (engine: Engine): QueryContext => new QueryContext(new Session(engine), { internal: true });

/** The definition of a table without what is of this one table only. */
const plainText = ({ uuid: _uuid, attach: _attach, ...rest }: CreateQuery): string => formatNode(rest);

/** Collects rows for a table such as `system.part_log`, and writes them from time to time. */
export class SystemLog {
	readonly #engine: Engine;
	readonly #name: string;
	readonly #interval: number;
	readonly #make: () => Table;
	/** What the table must look like; undefined once that is known to be so. */
	#definition: string | undefined;
	#rows: LogRow[] = [];
	#isScheduled = false;
	/** The flush that runs, so that there is one at a time. */
	#flushing: Promise<void> = Promise.resolve();

	/** Rows wait at most `interval` milliseconds. `definition` makes the table if it is not one of the usual ones. */
	constructor(engine: Engine, name: string, interval: number, definition?: string) {
		this.#engine = engine;
		this.#name = name;
		this.#interval = interval;
		this.#make = () => (definition === undefined ? makeSystemTable(name, engine) : makeStored(definition, engine));
		this.#definition = definition;
	}

	/** The table for the list of those in the database `system`. */
	get maker(): TableMaker {
		return [this.#name, this.#make];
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

	/** Adds a row that is made as those of a table that shows the state of the engine. */
	addItem<Item>(columns: SystemColumns<Item>, item: Item, context: QueryContext): LogRow {
		const cells = Object.entries(columns).map(([name, [type, cell]]) => [name, cellValue(cell?.(item, context), parseType(type))]);
		const row: LogRow = Object.fromEntries(cells);
		this.add(row);
		return row;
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
		const table = this.#make();
		catalog.getDatabase("system").changes!.add(table);
		return table;
	}

	/** A table from another configuration goes on under another name, and the log gets a new one. */
	async #replaceOther(): Promise<void> {
		const definition = this.#definition;
		this.#definition = undefined;
		const { catalog, log } = this.#engine;
		const other = catalog.find({ database: "system", name: this.#name })?.definition;
		if (definition === undefined || !other) return;
		const [before, now] = [other, parseStatement(definition, { maxDepth: 0 }) as CreateQuery].map(plainText);
		if (before === now) return;
		let number = 0;
		while (catalog.find({ database: "system", name: `${this.#name}_${number}` })) number++;
		const [from, to] = [this.#name, `${this.#name}_${number}`].map(backQuoteIfNeeded);
		const message = `Existing table system.${from} for system log has obsolete or different structure. Renaming it to ${to}.`;
		log("information", "SystemLog", `${message}\nOld: ${before}\nNew: ${now}`);
		await executeQuery(`RENAME STREAM system.${from} TO system.${to}`, internalContext(this.#engine));
	}

	async #flush(): Promise<void> {
		await this.#replaceOther();
		const table = this.#table();
		const rows = this.#rows;
		if (rows.length === 0) return;
		this.#rows = [];
		const context = internalContext(this.#engine);
		const header = table.metadata.columns.ordinary.map(({ name, type }) => ({ name, type }));
		const columns = header.map(({ name, type }) => type.columnOf(rows.map((row) => row[name] ?? type.defaultValue())));
		const writer = await TableWriter.open(table, header, context);
		await writer.write(new Chunk(columns, rows.length));
		await writer.finish();
	}
}
