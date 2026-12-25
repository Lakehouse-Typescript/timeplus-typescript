import { checkCodec } from "../../common/compression/index.ts";
import { DbError, toDbError } from "../../common/errors.ts";
import { randomUuid } from "../../common/uuid.ts";
import type { ColumnDeclaration, CreateQuery, Expression } from "../../parser/ast.ts";
import { backQuoteIfNeeded, cloneNode, formatNode } from "../../parser/index.ts";
import type { Database, DatabaseChanges } from "../../storage/catalog.ts";
import { checkColumnType } from "../../storage/check-types.ts";
import { ColumnsDescription } from "../../storage/columns.ts";
import { sharedEngines } from "../../storage/definition-history.ts";
import { findTableEngine, createTable as makeTable } from "../../storage/engines/registry.ts";
import { checkFlatDefaults, makeColumns } from "../../storage/make-columns.ts";
import type { Table, TableId } from "../../storage/table.ts";
import { normalPath, relativePath, relativeTo } from "../../storage/user-files.ts";
import { isMaterializedView } from "../../storage/view-kinds.ts";
import { type DataType, parseTypeNode } from "../../types/index.ts";
import { hasDynamicSubcolumns } from "../../types/subcolumns.ts";
import type { Engine, QueryContext } from "../context.ts";
import { addDefaultDatabase } from "../default-database.ts";
import { executeStatement, registerStatement } from "../execute.ts";
import { runTableFunction } from "../find-table.ts";
import { isParameterizedView } from "../parameters.ts";
import { describeQuery } from "../query.ts";
import { applyWithSubquery, normalizeFunctionNames } from "../rewrite/index.ts";
import { QueryRewriteContext } from "../rewrite-context.ts";
import { databaseOf, dropTable, noDefinition, nothing } from "./common.ts";
import { createDatabase } from "./create-database.ts";
import { dependenciesOf } from "./dependencies.ts";
import { addExternalEngine, addReservedColumns, addStreamEngine, addStreamKeys, checkStreamSettings } from "./stream-definition.ts";

const objectNames: Partial<Record<CreateQuery["object"], string>> = {
	database: "Database",
	random_stream: "RandomStream",
	null_stream: "NullStream",
	external_stream: "ExternalStream",
	external_table: "ExternalTable",
	dictionary: "Dictionary",
	view: "View",
	materialized_view: "MaterializedView",
	scheduled_materialized_view: "ScheduledMaterializedView",
};

const isAnyView = ({ object }: CreateQuery): boolean => object === "view" || isMaterializedView(object);
const isExternal = ({ object }: CreateQuery): boolean => object === "external_stream" || object === "external_table";
/** Columns as they stand in the definition of a table. */
export function declarationsOf(columns: ColumnsDescription): ColumnDeclaration[] {
	return Array.from(columns, ({ name, type, defaultKind, defaultExpression, comment, codec, ttl, settings }) => ({
		kind: "column",
		name,
		type: parseTypeNode(type.name),
		...(defaultKind && { default: { type: defaultKind, ...(defaultExpression && { expression: cloneNode(defaultExpression) }) } }),
		...(comment && { comment }),
		...(codec && { codec: codec as ColumnDeclaration["codec"] & object }),
		...(ttl && { ttl }),
		...(settings && { settings: [...settings] }),
	}));
}

const codecsOf =
	({ settings }: QueryContext, attach: boolean) =>
	(codec: Expression, type: DataType): Expression =>
		checkCodec(codec, type, {
			allowSuspicious: attach || settings.bool("allow_suspicious_codecs"),
			allowExperimental: attach || settings.bool("allow_experimental_codecs"),
		});

function sourceTable({ asTable }: CreateQuery, context: QueryContext): Table {
	return context.catalog.get({ database: asTable!.database ?? context.currentDatabase, name: asTable!.table });
}

/** Columns that a table without a list of them gets from what stands behind `AS`; undefined if there is nothing. */
async function findInherited(query: CreateQuery, context: QueryContext): Promise<ColumnsDescription | undefined> {
	if (query.asTable) return sourceTable(query, context).metadata.columns;
	if (query.select) {
		const { header } = await describeQuery(cloneNode(query.select), formatNode(query.select), context);
		return ColumnsDescription.of(header);
	}
	if (query.asFunction) return (await runTableFunction(cloneNode(query.asFunction), context)).metadata.columns;
	return undefined;
}

/** Fills in what a stream has without being asked. */
async function completeStream(query: CreateQuery, context: QueryContext): Promise<void> {
	const { engine } = query.storage ?? {};
	if (isAnyView(query) || query.object === "dictionary" || query.object === "random_stream" || query.object === "null_stream") return;
	if (isExternal(query) || (engine && engine.name !== "Stream")) return;
	if (!engine) {
		const { catalog, currentDatabase } = context;
		if (catalog.database(query.database ?? currentDatabase)?.changes?.configure?.(query)) return;
		addStreamEngine(query, context.engine.streamSettings);
	}
	await listColumns(query, context);
	addReservedColumns(query);
	addStreamKeys(query);
	checkStreamSettings(query);
}

/** The same, but no columns if there is nothing to take them from. */
export async function inheritedColumns(query: CreateQuery, context: QueryContext): Promise<ColumnsDescription> {
	if (query.object === "dictionary" || isParameterizedView(query)) return new ColumnsDescription([]);
	return (await findInherited(query, context)) ?? new ColumnsDescription([]);
}

async function listColumns(query: CreateQuery, context: QueryContext): Promise<void> {
	if (query.columns) return;
	const columns = await findInherited(query, context);
	query.columns = { kind: "columns_definition", columns: columns ? declarationsOf(columns) : [] };
}

/** Works out the columns, and writes them into the query in the form in which they are kept. */
async function resolveColumns(query: CreateQuery, context: QueryContext): Promise<ColumnsDescription> {
	const attach = query.attach ?? false;
	const definition = query.columns;
	let columns: ColumnsDescription;
	if (definition) {
		if (query.asFunction && (definition.indices || definition.constraints)) {
			throw new DbError("INCORRECT_QUERY", "Indexes and constraints are not supported for the current engine");
		}
		columns = await makeColumns(definition.columns, context, { attach, codec: codecsOf(context, attach) });
	} else {
		if (isParameterizedView(query) || query.object === "dictionary") return new ColumnsDescription([]);
		const inherited = await findInherited(query, context);
		if (!inherited && !findTableEngine(query.storage?.engine?.name ?? "")?.features.schemaInference) {
			const message = "Incorrect CREATE query: required list of column descriptions or AS section or SELECT.";
			throw new DbError("INCORRECT_QUERY", message);
		}
		columns = inherited ?? new ColumnsDescription([]);
	}
	const source = !definition && query.asTable ? sourceTable(query, context).metadata : undefined;
	const keepsIndexes = query.storage?.engine?.name.endsWith("MergeTree");
	query.columns = {
		kind: "columns_definition",
		...(source?.constraints && { constraints: source.constraints.map((constraint) => constraint.definition) }),
		...(keepsIndexes && source?.indexes && { indices: source.indexes.map((index) => index.definition) }),
		...definition,
		columns: declarationsOf(columns),
	};
	checkStructure(query, columns, context);
	return columns;
}

function checkStructure(query: CreateQuery, columns: ColumnsDescription, context: QueryContext): void {
	const names = new Set<string>();
	for (const { name } of columns) {
		if (names.has(name)) throw new DbError("DUPLICATE_COLUMN", `Column ${backQuoteIfNeeded(name)} already exists`);
		names.add(name);
	}
	const engine = query.storage?.engine?.name ?? "";
	if ((engine === "Stream" || engine.endsWith("MergeTree")) && names.has("_row_exists")) {
		const message = `Cannot create table with column '_row_exists' for *${engine} engines because it is reserved for lightweight delete feature`;
		throw new DbError("ILLEGAL_COLUMN", message);
	}
	if (query.attach || isMaterializedView(query.object)) return;
	for (const { type } of columns.physical) checkColumnType(type, context.settings);
}

function resolveEngine(query: CreateQuery, context: QueryContext): void {
	if (query.asFunction) return;
	if (query.storage || query.object === "dictionary" || isAnyView(query)) {
		const engine = query.temporary ? query.storage?.engine : undefined;
		if (!engine || engine.name === "Memory") return;
		throw new DbError("INCORRECT_QUERY", `Temporary tables can only be created with ENGINE = Memory, not ${engine.name}`);
	}
	if (query.temporary) {
		query.storage = { kind: "storage", engine: { kind: "function", name: "Memory", args: [], noBrackets: true } };
		return;
	}
	if (!query.asTable) return;
	const { id, definition } = sourceTable(query, context);
	const name = `${backQuoteIfNeeded(id.database)}.${backQuoteIfNeeded(id.name)}`;
	if (definition?.object === "view") throw new DbError("INCORRECT_QUERY", `Cannot CREATE a stream AS ${name}, it is a View`);
	if (definition?.object === "dictionary") {
		throw new DbError("INCORRECT_QUERY", `Cannot CREATE a stream AS ${name}, it is a Dictionary`);
	}
	if (definition?.storage) query.storage = cloneNode(definition.storage);
	else if (definition?.asFunction) query.asFunction = cloneNode(definition.asFunction);
	else throw new DbError("LOGICAL_ERROR", "Cannot set engine, it's a bug.");
}

/** The definition without what only mattered for the statement that made the table. */
export function definitionOf(query: CreateQuery, id: TableId): CreateQuery {
	const { attach, attachShort, attachFrom, ifNotExists, orReplace, output, asTable, select, uuid, ...rest } = query;
	const definition: CreateQuery = { ...rest, table: id.name };
	if (id.database) definition.database = id.database;
	if (id.uuid) definition.uuid = id.uuid;
	if (isAnyView(query) && select) definition.select = select;
	const { columns } = definition;
	for (const part of ["indices", "constraints", "projections"] as const) if (columns?.[part]?.length === 0) delete columns[part];
	return definition;
}

/** Makes the table itself, for a new one as well as for one that is loaded. */
export async function buildTable(
	query: CreateQuery,
	id: TableId,
	path: string,
	columns: ColumnsDescription,
	context: QueryContext,
): Promise<Table> {
	let table: Table;
	if (query.asFunction) {
		table = await runTableFunction(cloneNode(query.asFunction), context);
		table.rename(id);
	} else {
		table = await makeTable({ query, id, path, columns, context, attach: query.attach ?? false });
	}
	if (columns.size === 0 && table.metadata.columns.size > 0 && query.object !== "dictionary" && !isParameterizedView(query)) {
		// Defaults that an external stream has found somewhere else are not a part of its definition.
		const found = table.engine === "ExternalStream" ? ColumnsDescription.of(table.metadata.columns) : table.metadata.columns;
		query.columns = { kind: "columns_definition", ...query.columns, columns: declarationsOf(found) };
	}
	table.definition = definitionOf(query, id);
	return table;
}

function checkTable(table: Table): void {
	const { columns } = table.metadata;
	const { features } = table;
	if (!(features.dynamicSubcolumns ?? features.subcolumns) && columns.all.some(({ type }) => hasDynamicSubcolumns(type))) {
		throw new DbError(
			"ILLEGAL_COLUMN",
			`Cannot create table with column of type Object, because storage ${table.engine} doesn't support dynamic subcolumns`,
		);
	}
	const counters = columns.all.filter(({ defaultKind }) => defaultKind === "auto_increment").length;
	if (counters === 0) return;
	if (!features.autoIncrement) throw new DbError("UNSUPPORTED", "Current stream type doesn't support auto increment column");
	if (counters > 1) throw new DbError("UNSUPPORTED", "Only one auto increment column is supported");
}

function chooseUuid(query: CreateQuery, { name }: Database, { hasUuids }: DatabaseChanges): string | undefined {
	const isDictionary = query.object === "dictionary";
	if (!hasUuids) {
		if (!query.uuid && !query.toInnerUuid) return undefined;
		const what = isDictionary ? "Dictionary" : "Table";
		throw new DbError("INCORRECT_QUERY", `${what} UUID specified, but engine of database ${name} is not Atomic`);
	}
	if (query.attach && !query.attachFrom && !query.uuid) {
		const what = isDictionary ? "DICTIONARY" : "TABLE";
		const table = backQuoteIfNeeded(query.table!);
		throw new DbError(
			"INCORRECT_QUERY",
			`Incorrect ATTACH ${what} query for Atomic database engine. Use one of the following queries instead:\n1. ATTACH ${what} ${table};\n2. CREATE ${what} ${table} <stream definition>;\n3. ATTACH ${what} ${table} FROM '/path/to/data/' <stream definition>;\n4. ATTACH ${what} ${table} UUID '<uuid>' <stream definition>;`,
		);
	}
	return query.uuid ?? randomUuid();
}

/** The folder that `ATTACH … FROM` names, as the files of the engine know it. */
function attachedFolder(path: string, { files, userFiles }: Engine): string {
	const { folder } = userFiles;
	const full = normalPath(path.startsWith("/") ? path : `${folder}/${path}`);
	if (!full.startsWith(`${folder}/`)) {
		throw new DbError("PATH_ACCESS_DENIED", `Data directory ${full} must be inside ${folder}/ to attach it`);
	}
	return files.root === undefined ? relativePath(userFiles, full) : relativeTo(normalPath(files.root), full);
}

async function checkStream({ database, name, uuid }: TableId, columns: ColumnsDescription, context: QueryContext): Promise<void> {
	try {
		await checkFlatDefaults(columns, context);
	} catch (error) {
		const what = `Failed to create stream: {ns=${database} name=${name} id=${uuid}}.`;
		throw new DbError(toDbError(error).codeName, `Failed to create stream '${database}.${name}', error=${what}`);
	}
}

/** Gives false if there was a table already and that is fine. */
async function addTable(query: CreateQuery, columns: ColumnsDescription, context: QueryContext): Promise<boolean> {
	const name = query.table!;
	if (query.temporary) {
		const { temporaryTables } = context.session;
		context.session.checkKept();
		if (temporaryTables.has(name)) {
			if (query.ifNotExists) return false;
			throw new DbError("STREAM_ALREADY_EXISTS", `Temporary table ${backQuoteIfNeeded(name)} already exists.`);
		}
		const table = await buildTable(query, { database: "", name }, "", columns, context);
		await table.startup();
		temporaryTables.set(name, table);
		return true;
	}
	const { catalog } = context;
	const database = catalog.getDatabase(query.database!);
	const changes = databaseOf(database);
	const uuid = chooseUuid(query, database, changes);
	const what = objectNames[query.object] ?? "Stream";
	const exists = query.object === "dictionary" ? "DICTIONARY_ALREADY_EXISTS" : "STREAM_ALREADY_EXISTS";
	const old = database.table(name);
	if (old) {
		if (query.ifNotExists) return false;
		if (!query.orReplace)
			throw new DbError(exists, `${what} ${backQuoteIfNeeded(database.name)}.${backQuoteIfNeeded(name)} already exists`);
		await dropTable(old, context);
	} else if (!query.attach) {
		try {
			changes.checkName(name);
		} catch (error) {
			if (query.ifNotExists) return false;
			throw error;
		}
	} else if (query.attachShort && changes.bringBack) {
		await changes.bringBack(name);
		return true;
	}
	if (isMaterializedView(query.object) && !query.to && !query.attach && uuid) query.toInnerUuid ??= randomUuid();
	const id: TableId = { database: database.name, name, uuid };
	const path = changes.dataPath(id);
	// It would take the folder of the whole engine for its own, and remove it with everything in it.
	if (path === "" && query.object === "stream") throw new DbError("INCORRECT_FILE_NAME", "MergeTree storages require data path");
	const { files } = context.engine;
	if (!query.attach && path !== "" && files.exists(path))
		throw new DbError(exists, `Directory for ${what.toLowerCase()} data ${path}/ already exists`);
	if (query.uuid) {
		const mustNotWait = context.settings.bool("database_atomic_wait_for_drop_and_detach_synchronously");
		if (query.attach && !mustNotWait) await catalog.former.waitForUuid(query.uuid, context);
		catalog.former.checkUuid(query.uuid);
	}
	const { attachFrom } = query;
	const bringsData = attachFrom !== undefined && files.exists(attachFrom);
	if (bringsData) files.rename(attachFrom, path);
	const unfinished = !query.attach && path !== "" && uuid ? catalog.former.begin(id, query) : undefined;
	let table: Table | undefined;
	let isAdded = false;
	try {
		table = await buildTable(query, id, path, columns, context);
		if (attachFrom !== undefined && table.dataPath === undefined) {
			const reason = "because such streams do not store any data on disk. Use CREATE instead.";
			throw new DbError("NOT_IMPLEMENTED", `ATTACH ... FROM ... query is not supported for ${table.engine} engine, ${reason}`);
		}
		checkTable(table);
		if (!query.attach && sharedEngines.has(table.engine)) await checkStream(id, columns, context);
		await changes.add(table, context.session.user);
		isAdded = true;
		await table.startup();
	} catch (error) {
		// The definition that a detached table was attached from stays.
		if (isAdded && query.attachShort) await changes.detach(name, false);
		else if (isAdded) await changes.remove(name);
		if (bringsData) files.rename(path, attachFrom);
		else if (!query.attach) {
			await table?.shutdown(true);
			await table?.drop();
		}
		unfinished?.end();
		throw error;
	}
	unfinished?.end();
	catalog.dependencies.set(id, dependenciesOf(table.definition!, context));
	return true;
}

/** `ATTACH STREAM name` alone takes what is in the file. */
function readSavedQuery(query: CreateQuery, context: QueryContext): CreateQuery {
	const database = context.catalog.getDatabase(query.database ?? context.currentDatabase);
	const name = query.table!;
	const saved = databaseOf(database).savedDefinition(name);
	const place = `${backQuoteIfNeeded(database.name)}.${backQuoteIfNeeded(name)}`;
	if (!saved) throw noDefinition(database, name);
	if (query.object !== "dictionary" && saved.object === "dictionary") {
		throw new DbError("INCORRECT_QUERY", `Cannot ATTACH TABLE ${place}, it is a Dictionary`);
	}
	if (query.object === "dictionary" && saved.object !== "dictionary") {
		throw new DbError("INCORRECT_QUERY", `Cannot ATTACH DICTIONARY ${place}, it is a Table`);
	}
	return { ...cloneNode(saved), attach: true, attachShort: true, ...(query.ifNotExists && { ifNotExists: true }) };
}

async function createTable(statement: CreateQuery, context: QueryContext): Promise<void> {
	let query = statement;
	if (query.temporary && query.database !== undefined) {
		throw new DbError(
			"BAD_DATABASE_FOR_TEMPORARY_STREAM",
			"Temporary streams cannot be inside a database. You should not specify a database for a temporary table.",
		);
	}
	const { currentDatabase } = context;
	if (!query.attach) await completeStream(query, context);
	if (isExternal(query)) addExternalEngine(query);
	if (isMaterializedView(query.object) || query.object === "random_stream") {
		await listColumns(query, context);
		addReservedColumns(query);
	}
	if (query.attach && !query.storage && !query.columns) query = readSavedQuery(query, context);
	if (query.attachFrom !== undefined) query.attachFrom = attachedFolder(query.attachFrom, context.engine);
	if (!query.temporary) query.database ??= currentDatabase;
	if (query.to) query.to.database ??= currentDatabase;
	if (query.select && isAnyView(query)) {
		for (const select of query.select.queries) if (select.kind === "select") applyWithSubquery(select);
		addDefaultDatabase(query.select, currentDatabase, context);
	}
	if (query.columns) addDefaultDatabase(query.columns, currentDatabase, context);
	const columns = await resolveColumns(query, context);
	resolveEngine(query, context);
	const { select, temporary, database, table } = query;
	const created = await addTable(query, columns, context);
	if (!created || !select || query.attach || isAnyView(query)) return;
	await executeStatement({ kind: "insert", ...(!temporary && { database: database! }), table: table!, select }, context.child());
}

registerStatement("create", async (query, context) => {
	normalizeFunctionNames(query, new QueryRewriteContext(context));
	const { engine } = query.storage ?? {};
	const time = engine?.name === "Stream" ? query.columns?.columns.find(({ name }) => name === "_tp_time") : undefined;
	if (time?.type && time.type.name !== "datetime64") {
		throw new DbError("ILLEGAL_COLUMN", `The type of _tp_time column must be datetime64, but got ${time.type.name}`);
	}
	delete query.output;
	if (query.table !== undefined) await createTable(query, context);
	else {
		try {
			await createDatabase(query, context);
		} catch (error) {
			if (query.attach) throw error;
			const failure = toDbError(error);
			failure.message = `Failed to create database, error=${failure.message}`;
			throw failure;
		}
	}
	return nothing;
});
