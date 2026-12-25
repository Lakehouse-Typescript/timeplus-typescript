import { DbError } from "../../common/errors.ts";
import type { Settings } from "../../common/settings.ts";
import { randomUuid } from "../../common/uuid.ts";
import type { CreateQuery, FunctionCall, StorageDefinition } from "../../parser/ast.ts";
import { cloneNode } from "../../parser/index.ts";
import type { LocalCatalog } from "../../storage/local-catalog.ts";
import { QueryContext, Session } from "../context.ts";
import { loadTables } from "./load.ts";

/** What the engines of databases take. */
const engines: Readonly<Record<string, { arguments?: boolean; overrides?: boolean }>> = {
	Atomic: {},
	Ordinary: {},
	Memory: {},
	Lazy: { arguments: true },
	Dictionary: {},
	Filesystem: { arguments: true },
	MySQL: { arguments: true },
	PostgreSQL: { arguments: true },
	Iceberg: { arguments: true },
};

/** `CREATE DATABASE … SETTINGS type = 'mysql', address = '…'` is another way to write `ENGINE = MySQL('…')`. */
function engineFromSettings(storage: StorageDefinition): FunctionCall | undefined {
	const { settings } = storage;
	if (storage.engine || !settings) return storage.engine;
	const take = (name: string, required = true): FunctionCall["args"][number] | undefined => {
		const place = settings.findIndex((change) => change.name === name);
		if (place >= 0) return { kind: "literal", value: settings.splice(place, 1)[0]!.value };
		if (required) throw new DbError("BAD_ARGUMENTS", `Setting ${name} is not set.`);
		return undefined;
	};
	const build = (name: string, ...args: (FunctionCall["args"][number] | undefined)[]): FunctionCall => ({
		kind: "function",
		name,
		args: args.filter((argument) => argument !== undefined),
		noBrackets: true,
	});
	const type = take("type", false);
	if (!type) throw new DbError("BAD_ARGUMENTS", "Database 'type' missing in SETTINGS");
	const name = type.kind === "literal" && type.value.type === "string" ? type.value.value : "";
	const server = ["address", "database", "user", "password"];
	switch (name) {
		case "mysql":
			return build("MySQL", ...server.map((one) => take(one)));
		case "postgresql": {
			const args = server.map((one) => take(one));
			const schema = take("schema", false);
			return build("PostgreSQL", ...args, schema, schema && take("use_table_cache", false));
		}
		case "iceberg":
			return build("Iceberg", take("catalog_uri"));
		default:
			throw new DbError("BAD_ARGUMENTS", `Unknown database engine type: type=${name}`);
	}
}

/** Engines that have to be allowed first. */
const experimental: Readonly<Record<string, string>> = {
	Replicated: "allow_experimental_database_replicated",
	MaterializedPostgreSQL: "allow_experimental_database_materialized_postgresql",
};

function checkEngine({ storage, overrides }: CreateQuery, settings: Settings): void {
	const { engine, partitionBy, primaryKey, orderBy, sampleBy } = storage!;
	const { name } = engine!;
	const features = engines[name];
	const setting = experimental[name];
	// The settings of the server decide, not those of the query.
	if (setting && !settings.bool(setting)) {
		throw new DbError("UNKNOWN_DATABASE_ENGINE", `${name} is an experimental database engine. Enable ${setting} to use it.`);
	}
	if (!features) throw new DbError("UNKNOWN_DATABASE_ENGINE", `Unknown database engine: ${name}`);
	if (engine!.args.length > 0 && !features.arguments) {
		throw new DbError("BAD_ARGUMENTS", `Database engine \`${name}\` cannot have arguments`);
	}
	if (engine!.parameters || partitionBy || primaryKey || orderBy || sampleBy) {
		throw new DbError(
			"UNKNOWN_ELEMENT_IN_AST",
			`Database engine \`${name}\` cannot have parameters, primary_key, order_by, sample_by, settings`,
		);
	}
	if (overrides && !features.overrides) throw new DbError("BAD_ARGUMENTS", `Database engine \`${name}\` cannot have table overrides`);
}

/** Text of the error of a file system that has a file already. */
const fileExists = (path: string): string =>
	`Cannot rename ${path}.tmp to ${path} because the second path already exists, errno: 17, strerror: File exists: , errno: 17, strerror: File exists`;

export async function createDatabase(query: CreateQuery, context: QueryContext): Promise<void> {
	const name = query.database!;
	const { settings } = context;
	const catalog = context.engine.catalog as LocalCatalog;
	if (catalog.database(name)) {
		if (query.ifNotExists) return;
		throw new DbError("DATABASE_ALREADY_EXISTS", `Database ${name} already exists.`);
	}
	const saved = catalog.savedDatabase(name);
	if (!query.storage && query.attach) {
		if (!saved) throw new DbError("UNKNOWN_DATABASE_ENGINE", "Database engine must be specified for ATTACH DATABASE query");
		await attachDatabase(saved, false, context);
		return;
	}
	if (!query.storage) {
		query.storage = { kind: "storage" };
		const engine = settings.string("default_database_engine") === "Ordinary" ? "Ordinary" : "Atomic";
		query.storage.engine = { kind: "function", name: engine, args: [], noBrackets: true };
	}
	const engine = engineFromSettings(query.storage);
	if (engine) query.storage.engine = engine;
	checkEngine(query, context.engine.settings);
	if (query.storage.engine!.name === "Ordinary" && !query.attach && !context.engine.settings.bool("allow_deprecated_database_ordinary")) {
		const message = "Ordinary database engine is deprecated (see also allow_deprecated_database_ordinary setting)";
		throw new DbError("UNKNOWN_DATABASE_ENGINE", message);
	}
	const isAtomic = query.storage.engine!.name === "Atomic";
	if (query.uuid && !isAtomic) {
		throw new DbError("INCORRECT_QUERY", `${query.storage.engine!.name} database engine does not support UUID`);
	}
	if (isAtomic && query.attach && !query.uuid) {
		const message = `UUID must be specified for ATTACH. If you want to attach existing database, use just ATTACH DATABASE ${name};`;
		throw new DbError("INCORRECT_QUERY", message);
	}
	if (isAtomic) query.uuid ??= randomUuid();
	const { attach, ifNotExists, ...definition } = query;
	if (attach) await attachDatabase(definition, !saved, context);
	else if (saved) throw new DbError("ATOMIC_RENAME_FAIL", fileExists(catalog.pathOf(name)));
	else {
		const database = catalog.make(cloneNode(definition));
		await database.open?.(context, true);
		catalog.keep(database);
	}
}

/** Brings back a database whose files are there. */
async function attachDatabase(definition: CreateQuery, isKept: boolean, context: QueryContext): Promise<void> {
	const catalog = context.engine.catalog as LocalCatalog;
	const database = catalog.createDatabase(definition, isKept);
	const { name } = database;
	try {
		await database.open?.(context, false);
		await loadTables(catalog, new QueryContext(new Session(context.engine), { internal: true }), name);
	} catch (error) {
		catalog.removeDatabase(name, true);
		throw error;
	}
}
