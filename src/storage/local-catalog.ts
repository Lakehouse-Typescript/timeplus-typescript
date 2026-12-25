import { bytesToString, stringToBytes } from "../common/bstr.ts";
import { DbError } from "../common/errors.ts";
import { NO_UUID } from "../common/uuid.ts";
import type { CreateQuery } from "../parser/ast.ts";
import { backQuote, backQuoteIfNeeded, cloneNode, formatNode, parseStatement } from "../parser/index.ts";
import { type Catalog, type Database, type DatabaseChanges, Dependencies } from "./catalog.ts";
import { DefinitionHistories, sharedEngines } from "./definition-history.ts";
import { escapeFileName, unescapeFileName } from "./file-name.ts";
import type { Files } from "./files.ts";
import { DROPPED, FormerTables, type FormerTablesOptions } from "./former-tables.ts";
import type { Table, TableId } from "./table.ts";

const DETACHED = ".detached";
/** Database, name and uuid of a dropped table. */
const leftoverName = /^([^.]+)\.([^.]+)\.([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.sql$/;

/** Makes databases by the name of their engine. */
type DatabaseMakers = Readonly<Record<string, (definition: CreateQuery) => Database>>;

/** What is left of a dropped table. */
interface Leftover {
	/** File with the definition. */
	readonly path: string;
	readonly id: TableId & { readonly uuid: string };
	/** Missing if nobody can read it. */
	readonly definition: CreateQuery | undefined;
}

/** Gets the path of a definition that cannot be read. */
type OnBroken = (path: string, error: unknown) => void;

/** Text of a definition file: everything that is needed to make the table again. Its name is that of the file. */
function definitionText(definition: CreateQuery): string {
	const { asTable, ifNotExists, orReplace, output, database, select, ...rest } = definition;
	const saved: CreateQuery = { ...rest };
	if (definition.object !== "dictionary") saved.attach = true;
	// The query of a view belongs to it, that of a stream has only filled it.
	if (select && (definition.object === "view" || definition.object === "materialized_view")) saved.select = select;
	if (definition.uuid) {
		if (definition.table !== undefined) saved.table = "_";
		else saved.database = "_";
	} else if (definition.table === undefined && database !== undefined) saved.database = database;
	return `${formatNode(saved, { multiline: true })}\n`;
}

function parseDefinition(files: Files, path: string): CreateQuery {
	const text = bytesToString(files.read(path));
	if (text.trim() === "") throw new DbError("SYNTAX_ERROR", `Metadata file ${path} is empty`);
	const statement = parseStatement(text, { maxDepth: 0, description: `in file ${path}` });
	if (statement.kind !== "create") throw new DbError("INCORRECT_QUERY", `Metadata file ${path} contains incorrect CREATE query`);
	return statement;
}

/** A database whose tables are all in memory. The definitions of an atomic one are kept in files too. */
class LocalDatabase implements Database, DatabaseChanges {
	name: string;
	definition: CreateQuery;
	readonly uuid: string;
	readonly engine: string;
	readonly hasUuids: boolean;
	readonly #files: Files;
	/** Folder with the definitions of the tables; undefined if they are not kept. */
	readonly #folder: string | undefined;
	readonly #tables = new Map<string, Table>();
	/** Definitions of detached tables, if they are not in files. */
	readonly #detached = new Map<string, CreateQuery>();
	/** Detached tables whose definitions Proton keeps for all servers of a cluster. Nobody finds them before the next start. */
	readonly #hidden = new Set<string>();
	/** Tables of the engine itself that nobody has asked for yet. */
	readonly #builtIn = new Map<string, () => Table>();

	readonly #histories: DefinitionHistories;

	constructor(files: Files, histories: DefinitionHistories, definition: CreateQuery) {
		this.#files = files;
		this.#histories = histories;
		this.name = definition.database!;
		this.definition = definition;
		this.engine = definition.storage!.engine!.name;
		this.uuid = definition.uuid ?? NO_UUID;
		this.hasUuids = this.engine === "Atomic";
		if (this.engine !== "Memory") this.#folder = this.hasUuids ? `store/${this.uuid}` : `metadata/${escapeFileName(this.name)}`;
	}

	get comment(): string {
		return this.definition.comment ?? "";
	}

	get changes(): DatabaseChanges {
		return this;
	}

	table(name: string): Table | undefined {
		const make = this.#builtIn.get(name);
		if (make) {
			this.#builtIn.delete(name);
			const table = make();
			if (table.dataPath === undefined) this.attach(table);
			else this.add(table);
		}
		return this.#tables.get(name);
	}

	tableNames(): Iterable<string> {
		return [...this.#tables.keys(), ...this.#builtIn.keys()].sort();
	}

	/** Tables that somebody has used or made. */
	get loaded(): Iterable<Table> {
		return this.#tables.values();
	}

	dataPath({ name, uuid }: TableId): string {
		return this.hasUuids ? `store/${uuid}` : `data/${escapeFileName(this.name)}/${escapeFileName(name)}`;
	}

	definitionPath(name: string): string {
		return this.#folder === undefined ? "" : `${this.#folder}/${escapeFileName(name)}.sql`;
	}

	savedDefinition(name: string): CreateQuery | undefined {
		const table = this.table(name);
		if (table) return table.definition;
		if (this.#hidden.has(name)) return undefined;
		const path = this.definitionPath(name);
		if (!path) return this.#detached.get(name);
		if (!this.#files.exists(path)) return undefined;
		const definition = parseDefinition(this.#files, path);
		definition.database = this.name;
		definition.table = name;
		return definition;
	}

	/** Names and definitions of all tables that are in files and not detached for good. `onBroken` gets those that cannot be read. */
	*savedDefinitions(onBroken?: OnBroken): Generator<CreateQuery, void> {
		if (this.#folder === undefined) return;
		const names = this.#files.list(this.#folder);
		for (const file of names) {
			if (!file.endsWith(".sql") || names.includes(file + DETACHED)) continue;
			let definition: CreateQuery | undefined;
			try {
				definition = this.savedDefinition(unescapeFileName(file.slice(0, -4)));
			} catch (error) {
				if (!onBroken) throw error;
				onBroken(`${this.#folder}/${file}`, error);
			}
			if (definition) yield definition;
		}
	}

	/** Adds a table of the engine itself, which is made when it is needed. One that keeps data may be there from the last time. */
	addBuiltIn(name: string, make: () => Table): void {
		if (this.#folder !== undefined && this.#files.exists(this.definitionPath(name))) return;
		this.#builtIn.set(name, make);
	}

	/** Adds a table that has its definition already. */
	attach(table: Table): void {
		this.#tables.set(table.id.name, table);
		this.#detached.delete(table.id.name);
		this.#hidden.delete(table.id.name);
	}

	forget(name: string): void {
		this.#tables.delete(name);
	}

	add(table: Table, user?: string): void {
		const { uuid } = table.id;
		const isKnown = uuid !== undefined && this.#histories.find(uuid) !== undefined;
		this.#write(table);
		if (!isKnown) this.#addVersion(table, user);
		this.attach(table);
	}

	save(table: Table, user?: string): void {
		this.#write(table);
		this.#addVersion(table, user);
	}

	#write({ id, definition }: Table): void {
		const path = this.definitionPath(id.name);
		if (!path || !definition) return;
		this.#files.write(path, stringToBytes(definitionText(definition)), { sync: true });
		this.#files.remove(path + DETACHED);
	}

	#addVersion({ id: { uuid }, definition, engine }: Table, user = "default", isRenamed = false): void {
		if (uuid && definition && sharedEngines.has(engine)) this.#histories.add(uuid, definitionText(definition), user, isRenamed);
	}

	detach(name: string, permanently: boolean): void {
		const table = this.#tables.get(name);
		this.#tables.delete(name);
		this.#builtIn.delete(name);
		const path = this.definitionPath(name);
		if (!path && table?.definition) this.#detached.set(name, table.definition);
		if (path && table && sharedEngines.has(table.engine)) this.#hidden.add(name);
		if (permanently && path) this.#files.write(path + DETACHED, new Uint8Array());
	}

	remove(name: string, keepAs?: string): void {
		const uuid = this.#tables.get(name)?.id.uuid;
		if (uuid) this.#histories.remove(uuid);
		this.#tables.delete(name);
		this.#builtIn.delete(name);
		const path = this.definitionPath(name);
		if (!path) return;
		if (keepAs !== undefined && this.#files.exists(path)) this.#files.rename(path, keepAs);
		else this.#files.remove(path);
	}

	rename(table: Table, name: string, user?: string): void {
		const old = table.id;
		const [from, to] = [this.definitionPath(old.name), this.definitionPath(name)];
		if (from && this.#files.exists(from)) this.#files.rename(from, to);
		this.#tables.delete(old.name);
		table.rename({ ...old, database: this.name, name });
		if (table.definition) {
			table.definition.database = this.name;
			table.definition.table = name;
		}
		this.#tables.set(name, table);
		this.#addVersion(table, user, true);
	}

	checkName(name: string): void {
		if (this.engine === "Lazy") throw new DbError("UNSUPPORTED_METHOD", "Lazy engine can be used only with *Log tables.");
		const path = this.definitionPath(name);
		if (!path || this.#hidden.has(name) || !this.#files.exists(path)) return;
		const how = this.#files.exists(path + DETACHED) ? "detached permanently" : "detached";
		throw new DbError("STREAM_ALREADY_EXISTS", `Metadata ${backQuote(this.name)}.${backQuote(name)} already exists (${how})`);
	}
}

/**
 * All databases of a server. `metadata/<database>.sql` says what a database is, and `store/<uuid of the database>/<table>.sql` what a
 * table is.
 */
export class LocalCatalog implements Catalog {
	readonly dependencies = new Dependencies();
	readonly histories: DefinitionHistories;
	readonly former: FormerTables;
	readonly #files: Files;
	readonly #databases = new Map<string, Database>();
	readonly #remote = new Map<string, Database>();
	readonly #makers: DatabaseMakers;

	/** `makers` are for engines of databases whose tables are made somewhere else. */
	constructor(options: FormerTablesOptions, makers: DatabaseMakers = {}) {
		const { files } = options;
		this.#files = files;
		this.#makers = makers;
		this.histories = new DefinitionHistories(files);
		this.former = new FormerTables(options);
	}

	/** Adds a database that is not kept in files. */
	add(database: Database): void {
		this.#databases.set(database.name, database);
		if (database.fetch) this.#remote.set(database.name, database);
	}

	get remote(): ReadonlyMap<string, Database> {
		return this.#remote;
	}

	database(name: string): Database | undefined {
		return this.#databases.get(name);
	}

	/** In the order of their names. */
	databases(): Iterable<Database> {
		return [...this.#databases.values()].sort((a, b) => (a.name < b.name ? -1 : 1));
	}

	/** The tables of all databases that somebody has used or made. */
	loaded(): Table[] {
		return [...this.#databases.values()].flatMap((database) => (database instanceof LocalDatabase ? [...database.loaded] : []));
	}

	/** Ends the work of all tables. */
	async shutdown(): Promise<void> {
		this.former.stop();
		for (const table of this.loaded()) await table.shutdown();
		for (const database of this.#remote.values()) await database.shutdown?.();
	}

	getDatabase(name: string): Database {
		const database = this.#databases.get(name);
		if (!database) throw new DbError("UNKNOWN_DATABASE", `Database ${backQuoteIfNeeded(name)} doesn't exist`);
		return database;
	}

	find({ database, name }: TableId): Table | undefined {
		return this.#databases.get(database)?.table(name);
	}

	get(id: TableId): Table {
		const table = this.getDatabase(id.database).table(id.name);
		if (table) return table;
		throw new DbError("UNKNOWN_STREAM", `Stream ${backQuoteIfNeeded(id.database)}.${backQuoteIfNeeded(id.name)} doesn't exist`);
	}

	/** The file with the definition of a database. */
	pathOf(name: string): string {
		return `metadata/${escapeFileName(name)}.sql`;
	}

	/** Makes the databases that are in the files. Their tables follow with {@link savedTables}. */
	load(): void {
		for (const file of this.#files.list("metadata")) {
			if (!file.endsWith(".sql")) continue;
			this.add(this.make(this.savedDatabase(unescapeFileName(file.slice(0, -4)))!));
		}
	}

	savedDatabase(name: string): CreateQuery | undefined {
		const path = this.pathOf(name);
		if (!this.#files.exists(path)) return undefined;
		const definition = parseDefinition(this.#files, path);
		definition.database = name;
		delete definition.attach;
		return definition;
	}

	/** Definitions of all tables in the files, or of those of one database. */
	*savedTables(name?: string, onBroken?: OnBroken): Generator<CreateQuery, void> {
		for (const database of this.#databases.values()) {
			const isWanted = name === undefined || database.name === name;
			if (database instanceof LocalDatabase && isWanted) yield* database.savedDefinitions(onBroken);
		}
	}

	/** Tables that were dropped before the last start, but whose data may still be there. */
	*leftovers(): Generator<Leftover, void> {
		for (const file of this.#files.list(DROPPED)) {
			const [database, name, uuid] = leftoverName.exec(file)?.slice(1) ?? [];
			if (!uuid) continue;
			const path = `${DROPPED}/${file}`;
			const id = { database: unescapeFileName(database!), name: unescapeFileName(name!), uuid };
			let definition: CreateQuery | undefined;
			try {
				definition = { ...parseDefinition(this.#files, path), database: id.database, table: id.name, uuid };
			} catch {
				// The uuid is enough to find most of the data.
			}
			yield { path, id, definition };
		}
	}

	/** Adds a table that was in the files. */
	attach(table: Table): void {
		const database = this.getDatabase(table.id.database);
		if (database instanceof LocalDatabase) database.attach(table);
	}

	/** Removes a table that cannot be used from memory. Its files stay. */
	forget({ id }: Table): void {
		const database = this.getDatabase(id.database);
		if (database instanceof LocalDatabase) database.forget(id.name);
	}

	/** Puts tables of the engine itself into a database, which is made if it is not there. */
	addBuiltIn(definition: CreateQuery, tables: Iterable<readonly [name: string, make: () => Table]>): void {
		const isKept = definition.storage!.engine!.name !== "Memory";
		const database = this.#databases.get(definition.database!) ?? this.createDatabase(definition, isKept);
		if (database instanceof LocalDatabase) for (const [name, make] of tables) database.addBuiltIn(name, make);
	}

	/** Makes a database that nobody sees yet. */
	make(definition: CreateQuery): Database {
		const make = this.#makers[definition.storage!.engine!.name];
		return make?.(definition) ?? new LocalDatabase(this.#files, this.histories, definition);
	}

	createDatabase(definition: CreateQuery, isKept = true): Database {
		const database = this.make(cloneNode(definition));
		this.keep(database, isKept);
		return database;
	}

	/** Adds a database, and writes it into a file unless it says otherwise. */
	keep(database: Database, isKept = true): void {
		if (isKept) this.#save(database);
		this.add(database);
	}

	#save({ name, definition }: Database): void {
		this.#files.write(this.pathOf(name), stringToBytes(definitionText(definition)), { sync: true });
	}

	removeDatabase(name: string, isDetached = false, withLeftovers = false): void {
		const database = this.#databases.get(name);
		if (!database) return;
		this.former.checkDatabase(name);
		this.#databases.delete(name);
		this.#remote.delete(name);
		if (isDetached) return;
		const folders =
			database.engine === "Atomic" ? [`store/${database.uuid}`] : [`data/${escapeFileName(name)}`, `metadata/${escapeFileName(name)}`];
		for (const folder of folders) {
			if (["Ordinary", "Lazy"].includes(database.engine) && !withLeftovers) this.#checkEmpty(folder);
			this.#files.remove(folder);
		}
		this.#files.remove(this.pathOf(name));
	}

	/** The files of detached tables, which are all that can be left in the folders of a database, are kept unless it is wanted otherwise. */
	#checkEmpty(folder: string): void {
		if (this.#files.list(folder).length === 0) return;
		const path = `${this.#files.root === undefined ? "" : `${this.#files.root}/`}${folder}/`;
		const message =
			`Cannot drop: filesystem error: in remove: Directory not empty ["${path}"]. Probably database contain some detached tables or ` +
			"metadata leftovers from Ordinary engine. If you want to remove all data anyway, try to attach database back and drop it again " +
			"with enabled force_remove_data_recursively_on_drop setting";
		throw new DbError("DATABASE_NOT_EMPTY", message);
	}

	renameDatabase(name: string, newName: string): void {
		const database = this.getDatabase(name);
		if (!(database instanceof LocalDatabase) || !database.hasUuids) {
			throw new DbError("NOT_IMPLEMENTED", `${database.engine}: RENAME DATABASE is not supported`);
		}
		this.#databases.delete(name);
		database.name = newName;
		database.definition.database = newName;
		this.add(database);
		this.#save(database);
		this.#files.remove(this.pathOf(name));
		for (const tableName of database.tableNames()) {
			const table = database.table(tableName)!;
			table.rename({ ...table.id, database: newName });
			if (table.definition) table.definition.database = newName;
		}
	}
}
