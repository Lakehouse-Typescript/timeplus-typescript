import "./aggregates/index.ts";
import "./functions/arrays/index.ts";
import "./functions/core/index.ts";
import "./functions/dates/index.ts";
import "./functions/hashing/index.ts";
import "./functions/misc/index.ts";
import "./functions/numbers/index.ts";
import "./functions/text/index.ts";
import "./formats/inputs.ts";
import "./formats/outputs.ts";
import "./interpreter/statements/index.ts";
import "./storage/engines/memory.ts";
import "./storage/engines/merge-tree.ts";
import "./storage/engines/null.ts";
import "./storage/engines/view.ts";
import "./storage/table-functions/simple.ts";
import "./storage/table-functions/streaming.ts";
import "./storage/view.ts";
import { Block } from "./common/block.ts";
import { ErrorCounts, EventCounters } from "./common/counters.ts";
import { Settings } from "./common/settings.ts";
import type { FunctionServices } from "./functions/function.ts";
import { type AccessControl, type Background, type Engine, QueryContext, Session } from "./interpreter/context.ts";
import { loadTables } from "./interpreter/statements/load.ts";
import { databaseDefinition } from "./storage/catalog.ts";
import type { Files } from "./storage/files.ts";
import { MemoryFiles } from "./storage/files.ts";
import { LocalCatalog } from "./storage/local-catalog.ts";
import { RowsTable } from "./storage/rows-table.ts";
import { SystemDatabase } from "./storage/system/database.ts";
import { NumbersTable } from "./storage/system/numbers.ts";
import { ZerosTable } from "./storage/system/zeros.ts";
import { types } from "./types/index.ts";

class TimerBackground implements Background {
	readonly #timers = new Set<ReturnType<typeof setTimeout>>();
	readonly #running = new Set<Promise<void>>();
	readonly #fail: (name: string, error: unknown) => void;

	constructor(fail: (name: string, error: unknown) => void) {
		this.#fail = fail;
	}

	schedule(work: () => void | Promise<void>, milliseconds: number, name: string): () => void {
		const timer = setTimeout(async () => {
			this.#timers.delete(timer);
			const running = (async () => work())().catch((error) => this.#fail(name, error));
			this.#running.add(running);
			await running;
			this.#running.delete(running);
		}, milliseconds);
		// A process with nothing else to do may end.
		(timer as { unref?(): void }).unref?.();
		this.#timers.add(timer);
		return () => {
			clearTimeout(timer);
			this.#timers.delete(timer);
		};
	}

	async stop(): Promise<void> {
		for (const timer of this.#timers) clearTimeout(timer);
		this.#timers.clear();
		await Promise.all(this.#running);
	}
}

export interface EngineOptions {
	/** Where data is kept; in memory if it is left out. */
	readonly files?: Files;
	/** Settings that every session starts with. */
	readonly settings?: Readonly<Record<string, string | number | boolean>>;
	readonly timeZone?: string;
	readonly access?: AccessControl;
	readonly log?: Engine["log"];
}

function systemTables(): SystemDatabase {
	const id = (name: string) => ({ database: "system", name });
	const dummy = new Block([{ name: "dummy", type: types.uint8, column: types.uint8.columnOf([0]) }], 1);
	return new SystemDatabase("system", [
		RowsTable.of(id("one"), dummy, "SystemOne"),
		new NumbersTable(id("numbers")),
		new NumbersTable(id("numbers_mt"), { manyThreads: true }),
		new ZerosTable(id("zeros"), undefined, false),
		new ZerosTable(id("zeros_mt"), undefined, true),
	]);
}

/** One database with its streams, settings and running queries. */
export class LocalEngine implements Engine {
	readonly files: Files;
	readonly catalog: LocalCatalog;
	readonly settings: Settings;
	readonly background: Background;
	readonly services: FunctionServices;
	readonly access: AccessControl | undefined;
	readonly timeZone: string;
	readonly queries = new Map<string, QueryContext>();
	readonly counters = new EventCounters();
	readonly errors = new ErrorCounts();
	readonly startTime = Date.now();
	readonly macros: ReadonlyMap<string, string> = new Map();
	readonly log: Engine["log"];

	constructor(options: EngineOptions = {}) {
		this.files = options.files ?? new MemoryFiles();
		this.settings = new Settings();
		for (const [name, value] of Object.entries(options.settings ?? {})) {
			this.settings.set(name, typeof value === "boolean" ? (value ? "1" : "0") : String(value));
		}
		this.services = { server: { startTime: this.startTime, macros: this.macros } };
		this.access = options.access;
		this.timeZone = options.timeZone ?? "UTC";
		this.log = options.log ?? (() => {});
		this.background = new TimerBackground((name, error) => this.log("error", name, String(error)));
		this.catalog = new LocalCatalog(this.files);
		this.catalog.load();
		this.catalog.add(systemTables());
		if (!this.catalog.database("default")) this.catalog.createDatabase(databaseDefinition("default"));
	}

	/** Loads the tables that are in the files. */
	async start(): Promise<void> {
		await loadTables(this.catalog, new QueryContext(new Session(this), { internal: true }));
	}

	/** Ends all work and writes down what is only in memory. */
	async stop(): Promise<void> {
		for (const database of this.catalog.databases()) {
			for (const name of database.tableNames()) await database.table(name)?.shutdown();
		}
		await this.background.stop();
	}
}
