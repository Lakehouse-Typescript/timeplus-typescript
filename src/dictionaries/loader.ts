import { DbError, SystemError, toDbError } from "../common/errors.ts";
import { NotReady } from "../functions/not-ready.ts";
import type { Engine } from "../interpreter/context.ts";
import { backQuote } from "../parser/index.ts";
import type { Table, TableId } from "../storage/table.ts";
import type { DictionaryConfig } from "./definition.ts";
import type { Dictionary } from "./dictionary.ts";
import { findLayout } from "./layouts/registry.ts";
import { randomBetween, waitAfterErrors } from "./pauses.ts";
import { RepeatedError } from "./repeated-error.ts";
import { makeSource } from "./sources/registry.ts";
import type { DictionarySource } from "./sources/source.ts";
import type { DictionaryStructure } from "./structure.ts";

export type LoadStatus = "NOT_LOADED" | "LOADED" | "FAILED" | "LOADING" | "FAILED_AND_RELOADING" | "LOADED_AND_RELOADING";

/** How often dictionaries are looked at that may have to be loaded again. */
const CHECK_PERIOD = 5000;

const never = Number.POSITIVE_INFINITY;

/** The table that a dictionary belongs to. */
type Owner = Pick<Table, "id" | "metadata">;

/** One dictionary, whether it is loaded or not. Times are in milliseconds since 1970, and 0 if there is none. */
export class DictionaryEntry {
	readonly table: Owner;
	readonly config: DictionaryConfig;
	/** The last version that could be loaded. */
	dictionary: Dictionary | undefined;
	/** Why the last loading failed. */
	error: DbError | undefined;
	loadingStart = 0;
	loadingEnd = 0;
	lastSuccess = 0;
	readonly #engine: Engine;
	#loading: Promise<void> | undefined;
	#errors = 0;
	#nextUpdate = never;

	constructor(table: Owner, config: DictionaryConfig, engine: Engine) {
		this.table = table;
		this.config = config;
		this.#engine = engine;
	}

	get id(): TableId {
		return this.table.id;
	}

	get status(): LoadStatus {
		const isLoading = this.#loading !== undefined;
		if (this.dictionary) return isLoading ? "LOADED_AND_RELOADING" : "LOADED";
		if (this.error) return isLoading ? "FAILED_AND_RELOADING" : "FAILED";
		return isLoading ? "LOADING" : "NOT_LOADED";
	}

	/** Milliseconds that the last loading took, or has taken so far. */
	get loadingDuration(): number {
		if (this.#loading) return Date.now() - this.loadingStart;
		return this.loadingEnd > 0 ? this.loadingEnd - this.loadingStart : 0;
	}

	get waitsForUpdate(): boolean {
		return this.#nextUpdate !== never;
	}

	/** Loads the dictionary, or a new version of it, which may take over what the last one had. The promise never fails. */
	load(fromStart = false): Promise<void> {
		this.#loading ??= this.#load(fromStart);
		return this.#loading;
	}

	async #load(fromStart: boolean): Promise<void> {
		this.loadingStart = Date.now();
		// The loading is under way for everybody before it can come to its end.
		await Promise.resolve();
		const { config, dictionary: previous } = this;
		const engine = this.#engine;
		const base = fromStart ? undefined : previous;
		let made: DictionarySource | undefined;
		try {
			if (!base) made = await makeSource({ config, structure: config.structure, engine });
			const source = made ?? base!.source.clone();
			const next = findLayout(config.layout).make({ table: this.table, config, source, engine, previous: base });
			await next.load();
			this.dictionary = next;
			previous?.close();
			if (made) previous?.source.close();
			this.error = undefined;
			this.#errors = 0;
			this.lastSuccess = Date.now();
		} catch (error) {
			made?.close();
			this.error = error instanceof DbError ? error : new DbError("DICTIONARIES_WAS_NOT_LOADED", this.#failure(error));
			this.#errors++;
			const what = previous ? "update" : "load";
			engine.log("error", "ExternalDictionariesLoader", `Could not ${what} external dictionary '${this.#name}': ${this.error.display()}`);
		}
		this.loadingEnd = Date.now();
		this.#loading = undefined;
		this.#planUpdate();
	}

	/** What a query gets to hear when the dictionary could not be loaded. Errors of other libraries lose a part of themselves on the way. */
	#problem(error: DbError): DbError {
		if (error.codeName === "STD_EXCEPTION") {
			return new RepeatedError("DICTIONARIES_WAS_NOT_LOADED", `Failed to load dictionary '${this.#name}': `, error);
		}
		if (error instanceof SystemError) return new SystemError(error.number, error.message.replace(/^mysqlxx::\w+: /, "Exception: "));
		return error.copy();
	}

	get #name(): string {
		return this.id.uuid ?? this.config.name;
	}

	#failure(error: unknown): string {
		return `Failed to load dictionary '${this.#name}': ${toDbError(error).message}`;
	}

	#planUpdate(): void {
		const { dictionary, config } = this;
		const { min, max } = config.lifetime;
		if (dictionary && (!dictionary.canBeUpdated || (min === 0 && max === 0))) this.#nextUpdate = never;
		else {
			const seconds = this.#errors > 0 ? waitAfterErrors(this.#errors) : randomBetween(min, max);
			this.#nextUpdate = Date.now() + seconds * 1000;
		}
	}

	/** Loads it again if its time has come and there may be something new. */
	async update(): Promise<void> {
		if (Date.now() < this.#nextUpdate || this.#loading) return;
		if (!this.dictionary && !this.error) return;
		if (this.dictionary && !this.error) {
			let isModified = true;
			try {
				isModified = await this.dictionary.source.isModified();
			} catch (error) {
				const reason = toDbError(error).display();
				this.#engine.log("error", "ExternalDictionariesLoader", `Could not check if '${this.#name}' was modified: ${reason}`);
			}
			if (!isModified) {
				this.#planUpdate();
				return;
			}
		}
		await this.load();
	}

	/** The dictionary. Throws `NotReady` while it is loaded for the first time, and the error if that has failed. */
	get(): Dictionary {
		if (this.dictionary) return this.dictionary;
		if (this.error) throw this.#problem(this.error);
		throw new NotReady(`Dictionary ${this.#name}`, this.load());
	}

	close(): void {
		this.dictionary?.close();
		this.dictionary?.source.close();
	}

	/** Loads all of it now, and throws if that fails. */
	async reload(): Promise<void> {
		await this.#loading;
		await this.load(true);
		if (this.error) throw this.#problem(this.error);
	}
}

/** The dictionaries of an engine. They are loaded when they are needed for the first time, and again when their lifetime is over. */
export class DictionaryLoader {
	readonly #engine: Engine;
	readonly #entries = new Map<object, DictionaryEntry>();
	#cancel: (() => void) | undefined;

	constructor(engine: Engine) {
		this.#engine = engine;
	}

	/** Makes a dictionary known, without loading it. */
	add(table: Owner, config: DictionaryConfig): DictionaryEntry {
		const entry = new DictionaryEntry(table, config, this.#engine);
		this.#entries.set(table, entry);
		this.#watch();
		return entry;
	}

	remove(table: Owner): void {
		this.#entries.get(table)?.close();
		this.#entries.delete(table);
	}

	get entries(): Iterable<DictionaryEntry> {
		return this.#entries.values();
	}

	/** Finds a dictionary by the name that a query has for it, with or without its database, or by its uuid. */
	find(name: string, currentDatabase: string): DictionaryEntry | undefined {
		for (const entry of this.#entries.values()) if (entry.id.uuid === name) return entry;
		const parts = name.split(".");
		if (parts.length > 2 || parts.includes("")) return undefined;
		const [database, table] = parts.length === 2 ? parts : [currentDatabase, name];
		const found = this.#engine.catalog.database(database!)?.table(table!);
		return found && this.#entries.get(found);
	}

	/** The same, for places where it has to be there. */
	require(name: string, currentDatabase: string): DictionaryEntry {
		const entry = this.find(name, currentDatabase);
		if (entry) return entry;
		throw new DbError("BAD_ARGUMENTS", `Dictionary (${backQuote(name)}) not found`);
	}

	/** Throws `NotReady` if the dictionary has to be loaded first. */
	get(name: string, currentDatabase: string): Dictionary {
		return this.require(name, currentDatabase).get();
	}

	/** Key and attributes, without loading anything. */
	structureOf(name: string, currentDatabase: string): DictionaryStructure {
		return this.require(name, currentDatabase).config.structure;
	}

	/** Loads all dictionaries again that somebody has used. */
	async reloadAll(): Promise<void> {
		for (const entry of [...this.#entries.values()]) if (entry.status !== "NOT_LOADED") await entry.reload();
	}

	/** Looks after lifetimes as long as there are dictionaries. */
	#watch(): void {
		this.#cancel ??= this.#engine.background.schedule(
			async () => {
				this.#cancel = undefined;
				if (this.#entries.size === 0) return;
				this.#watch();
				for (const entry of [...this.#entries.values()]) if (entry.waitsForUpdate) await entry.update();
			},
			CHECK_PERIOD,
			"ExternalDictionariesLoader",
		);
	}

	stop(): void {
		this.#cancel?.();
		this.#cancel = undefined;
		for (const { dictionary } of this.#entries.values()) dictionary?.source.close();
	}
}
