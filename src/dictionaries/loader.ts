import { DbError, SystemError, toDbError } from "../common/errors.ts";
import { NotReady } from "../functions/not-ready.ts";
import type { Engine } from "../interpreter/context.ts";
import { backQuote } from "../parser/index.ts";
import type { ConfigNode } from "../server/config/node.ts";
import type { TableId } from "../storage/table.ts";
import type { DictionaryConfig, DictionaryDescription } from "./definition.ts";
import { type DefinitionFiles, DefinitionReader } from "./definition-files.ts";
import type { Dictionary } from "./dictionary.ts";
import { type FileDefinition, FileDescription, loadedName } from "./file-definition.ts";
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

/** The table that a dictionary belongs to. One from a file has only a name. */
interface Owner {
	readonly id: TableId;
	readonly metadata: { readonly comment: string };
}

/** Whether two elements say the same, no matter in which order. */
function isSame(a: ConfigNode, b: ConfigNode, ignored: ReadonlySet<string> = new Set()): boolean {
	const sorted = ({ children }: ConfigNode): ConfigNode[] =>
		children.filter(({ name }) => !ignored.has(name)).sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
	const [mine, others] = [sorted(a), sorted(b)];
	if (mine.length !== others.length || (mine.length === 0 && a.text !== b.text)) return false;
	return mine.every((child, i) => child.name === others[i]!.name && isSame(child, others[i]!));
}

/** One dictionary, whether it is loaded or not. Times are in milliseconds since 1970, and 0 if there is none. */
export class DictionaryEntry {
	readonly table: Owner;
	/** The file that it comes from; nothing for one that a query made. */
	file: string | undefined;
	#description: DictionaryDescription;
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

	constructor(table: Owner, description: DictionaryDescription, engine: Engine) {
		this.table = table;
		this.#description = description;
		this.#engine = engine;
	}

	/** Gives it another definition. One that was tried before is loaded again, and stays as it was until then. */
	describe(description: DictionaryDescription): void {
		this.#description = description;
		if (this.dictionary || this.error || this.#loading) void this.reload().catch(() => {});
	}

	/** Key and attributes, without loading anything. Throws if the definition is wrong. */
	get structure(): DictionaryStructure {
		return this.dictionary?.structure ?? this.#description.structure;
	}

	get id(): TableId {
		return this.table.id;
	}

	/** What it is loaded under. */
	get name(): string {
		return loadedName(this.id);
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
		const { dictionary: previous } = this;
		const engine = this.#engine;
		const base = fromStart ? undefined : previous;
		let made: DictionarySource | undefined;
		try {
			const { config } = this.#description;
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
			engine.log("error", "ExternalDictionariesLoader", `Could not ${what} external dictionary '${this.name}': ${this.error.display()}`);
		}
		this.loadingEnd = Date.now();
		this.#loading = undefined;
		this.#planUpdate();
	}

	/** What a query gets to hear when the dictionary could not be loaded. Errors of other libraries lose a part of themselves on the way. */
	#problem(error: DbError): DbError {
		if (error.codeName === "STD_EXCEPTION") {
			return new RepeatedError("DICTIONARIES_WAS_NOT_LOADED", `Failed to load dictionary '${this.name}': `, error);
		}
		if (error instanceof SystemError) return new SystemError(error.number, error.message.replace(/^mysqlxx::\w+: /, "Exception: "));
		return error.copy();
	}

	#failure(error: unknown): string {
		return `Failed to load dictionary '${this.name}': ${toDbError(error).message}`;
	}

	#planUpdate(): void {
		const { dictionary } = this;
		const { min, max } = dictionary?.config.lifetime ?? { min: 0, max: 0 };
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
				this.#engine.log("error", "ExternalDictionariesLoader", `Could not check if '${this.name}' was modified: ${reason}`);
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
		throw new NotReady(`Dictionary ${this.name}`, this.load());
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

export interface DictionaryOptions {
	/** Dictionaries that are not made by queries. */
	readonly files?: DefinitionFiles;
	/** Whether all are loaded as soon as they are known. */
	loadsAtOnce?(): boolean;
}

/** The dictionaries of an engine. They are loaded when they are needed for the first time, and again when their lifetime is over. */
export class DictionaryLoader {
	readonly #engine: Engine;
	readonly #options: DictionaryOptions;
	readonly #reader: DefinitionReader | undefined;
	/** By the table that they belong to. */
	readonly #entries = new Map<object, DictionaryEntry>();
	/** Those from files, by name. */
	readonly #fromFiles = new Map<string, { readonly entry: DictionaryEntry; definition: FileDefinition }>();
	#hasStarted = false;
	#cancel: (() => void) | undefined;

	constructor(engine: Engine, options: DictionaryOptions = {}) {
		this.#engine = engine;
		this.#options = options;
		const { files } = options;
		if (files) this.#reader = new DefinitionReader(files, (level, message) => engine.log(level, "ExternalDictionariesLoader", message));
	}

	/** Called when all tables are there. */
	start(): void {
		this.#hasStarted = true;
		this.readFiles();
		this.#watch();
		if (!this.loadsAtOnce) return;
		for (const entry of this.#entries.values()) if (entry.status === "NOT_LOADED") void entry.load();
	}

	get loadsAtOnce(): boolean {
		return this.#options.loadsAtOnce?.() ?? false;
	}

	#add(table: Owner, description: DictionaryDescription): DictionaryEntry {
		const entry = new DictionaryEntry(table, description, this.#engine);
		this.#entries.set(table, entry);
		if (this.#hasStarted && this.loadsAtOnce) void entry.load();
		this.#watch();
		return entry;
	}

	/** Makes the dictionary of a table known. */
	add(table: Owner, config: DictionaryConfig): DictionaryEntry {
		return this.#add(table, { structure: config.structure, config });
	}

	remove(table: object): void {
		this.#entries.get(table)?.close();
		this.#entries.delete(table);
	}

	get entries(): Iterable<DictionaryEntry> {
		return this.#entries.values();
	}

	/** Whether a file has a dictionary with this name. */
	isInFile(name: string): boolean {
		return this.#fromFiles.has(name);
	}

	/** Takes over what has changed in the files. */
	readFiles(): void {
		const found = this.#reader?.read();
		if (!found) return;
		for (const [name, known] of this.#fromFiles) {
			const definition = found.get(name);
			if (definition) this.#replace(known, definition);
			else {
				this.remove(known.entry.table);
				this.#fromFiles.delete(name);
			}
		}
		for (const [name, definition] of found) {
			if (this.#fromFiles.has(name)) continue;
			const { id, comment, file } = definition;
			const entry = this.#add({ id, metadata: { comment } }, new FileDescription(definition));
			entry.file = file;
			this.#fromFiles.set(name, { entry, definition });
		}
	}

	#replace(known: { readonly entry: DictionaryEntry; definition: FileDefinition }, definition: FileDefinition): void {
		const { entry, definition: before } = known;
		if (before === definition) return;
		known.definition = definition;
		entry.file = definition.file;
		// The comment can change without anything else, and so can the name if there is a uuid.
		const { id, comment } = definition;
		Object.assign(entry.table, { id, metadata: { comment } });
		const ignored = new Set(id.uuid ? ["comment", "name", "database"] : ["comment"]);
		if (!isSame(before.node, definition.node, ignored)) entry.describe(new FileDescription(definition));
	}

	/** Finds a dictionary by the name that a query has for it, with or without its database, or by its uuid. Those in files come first. */
	find(name: string, currentDatabase: string): DictionaryEntry | undefined {
		const fromFile = this.#fromFiles.get(name);
		if (fromFile) return fromFile.entry;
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
		return this.require(name, currentDatabase).structure;
	}

	/** Loads all dictionaries again that somebody has used. */
	async reloadAll(): Promise<void> {
		for (const entry of [...this.#entries.values()]) if (entry.status !== "NOT_LOADED") await entry.reload();
	}

	/** Looks after lifetimes and files as long as there are dictionaries or files. */
	#watch(): void {
		this.#cancel ??= this.#engine.background.schedule(
			async () => {
				this.#cancel = undefined;
				if (this.#entries.size === 0 && !this.#reader) return;
				this.#watch();
				this.readFiles();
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
