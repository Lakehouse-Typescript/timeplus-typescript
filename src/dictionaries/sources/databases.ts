import { DbError, SystemError } from "../../common/errors.ts";
import { QueryContext, Session } from "../../interpreter/context.ts";
import type { SettingChange } from "../../parser/ast.ts";
import { type CollectionKeys, checkKeys } from "../../storage/collection-arguments.ts";
import { databaseAddresses } from "../../storage/external/databases/addresses.ts";
import { DEFAULT_POOL_SIZE } from "../../storage/external/databases/network.ts";
import type { MySqlServer } from "../../storage/external/mysql/pool.ts";
import { mySqlSettings, poolOptions } from "../../storage/external/mysql/settings.ts";
import type { PostgresServer } from "../../storage/external/postgresql/pool.ts";
import type { NamedCollections } from "../../storage/named-collections.ts";
import { CollectionOptions, type Options } from "../config.ts";
import { QueryBuilder, type QuerySource, type QueryStyle } from "../query-builder.ts";
import { type DatabaseLink, linkClickHouse, linkMySql, linkPostgres } from "./external.ts";
import { QueryDictionarySource, runHere } from "./queries.ts";
import { registerSource } from "./registry.ts";
import { type RemoteAddress, type RemoteDatabase, requireRemote } from "./remote.ts";
import { type SourceArguments, whileExecuting } from "./source.ts";

const words = (text: string): string[] => text.split(" ");

interface DatabaseKind {
	/** What comes before the name of the table in `system.dictionaries`. */
	readonly label: string;
	/** Names of the options; all others are errors. */
	readonly options?: ReadonlySet<string>;
	/** Names of options that begin with one of the others and are fine too. */
	readonly replicas?: boolean;
	/** The option with the name of the table. */
	readonly table: string;
	/** Where names of databases are looked for. */
	readonly database: readonly string[];
	/** An address and a user that count if the options do not say anything. */
	readonly defaults?: { readonly host: string; readonly port: number; readonly user: string };
	readonly style?: QueryStyle;
	/** What a named collection may have. The options are put into it. */
	readonly collection?: CollectionKeys;
}

const otherNames = /^(username|hostname|addresses_expr)$/;

const common = "host port user password db database update_field update_lag invalidate_query query where name";

const kinds = {
	timeplus: {
		label: "timeplus",
		options: new Set(words(`${common.replace("database ", "")} quota_key stream secure`)),
		table: "stream",
		database: ["db"],
		defaults: { host: "localhost", port: 8463, user: "default" },
	},
	clickhouse: {
		label: "clickhouse",
		options: new Set(words(`${common} quota_key table secure final`)),
		table: "table",
		database: ["db"],
		defaults: { host: "localhost", port: 8463, user: "default" },
	},
	mysql: {
		label: "MySQL",
		table: "table",
		database: ["db"],
		style: { withoutTuples: true },
		collection: {
			required: [],
			optional: words(
				"close_connection connect_timeout connect_timeout connection_auto_close connection_max_tries connection_pool_size " +
					"connection_wait_timeout db database dont_check_update_time enable_local_infile fail_on_connection_loss host invalidate_query " +
					"mysql_connect_timeout mysql_datatypes_support_level mysql_rw_timeout name opt_reconnect password port priority query " +
					"read_write_timeout rw_timeout schema share_connection socket ssl_ca ssl_cert ssl_key table update_field update_lag user where",
			),
			pattern: otherNames,
		},
	},
	postgresql: {
		label: "PostgreSQL",
		options: new Set(words(`${common} table schema background_reconnect priority`)),
		replicas: true,
		table: "table",
		database: ["database", "db"],
		style: { quote: (name) => `"${name.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`, withoutTuples: true },
		collection: {
			required: [],
			optional: words(
				"background_reconnect db database host invalidate_query name password port priority query schema table update_field update_lag user where",
			),
			pattern: otherNames,
		},
	},
} satisfies Readonly<Record<string, DatabaseKind>>;

type KindName = keyof typeof kinds;

const SECURE_PORT = 9440;

function checkNames(options: Options, { options: known, replicas }: DatabaseKind): void {
	const wrong = known && options.names.find((name) => !known.has(name) && !(replicas && name.startsWith("replica")));
	if (wrong === undefined) return;
	throw new DbError("BAD_ARGUMENTS", `Unexpected key \`${wrong}\` in dictionary source configuration`);
}

/** Options, with those of a named collection behind them if they name one. */
class Connection {
	readonly #options: Options;
	readonly #collection: ReturnType<NamedCollections["find"]>;

	constructor(options: Options, collections: NamedCollections, takesCollection: boolean) {
		this.#options = options;
		const name = takesCollection ? options.text("name", "") : "";
		if (name === "") return;
		this.#collection = collections.find(name);
		if (!this.#collection) throw new DbError("BAD_ARGUMENTS", `There is no collection named \`${name}\` in config`);
	}

	text(names: string | readonly string[], other = ""): string {
		const list = typeof names === "string" ? [names] : names;
		const own = list.find((name) => this.#options.has(name));
		if (own !== undefined) return this.#options.text(own);
		if (!this.#collection) return other;
		for (const name of list) {
			const value = this.#collection.get(name);
			if (value !== undefined) return value;
		}
		return "";
	}

	number(name: string, other: number): number {
		return this.#options.has(name) || !this.#collection ? this.#options.number(name, other) : Number(this.#collection.get(name) ?? other);
	}

	/** Throws if a collection leaves out something without which there is no connection. */
	check({ host, port, user }: RemoteAddress, table: string): void {
		if (!this.#collection || (host && port && user && table)) return;
		const problem = "Named collection of connection parameters is missing some of the parameters and dictionary parameters are not added";
		throw new DbError("BAD_ARGUMENTS", problem);
	}
}

/** The options of a dictionary, put into the named collection that they name. */
function inCollection(options: Options, keys: CollectionKeys, { namedCollections, settings }: SourceArguments["engine"]): Options {
	const own = options.names.map((name) => [name, options.text(name)] as const);
	const collection = namedCollections.get(options.text("name")).withValues(own, settings);
	checkKeys(collection, keys);
	return new CollectionOptions(collection);
}

/** The copies of a database. Each `replica` leaves to the options around it what it does not say. */
function replicasOf<Server>(options: Options, read: (replica: Options) => Server): (Server & { readonly priority: number })[] {
	const replicas = options.inner("replica");
	if (replicas.length === 0) return [{ ...read(options), priority: 0 }];
	return replicas.map((one) => ({ ...read(one), priority: one.number("priority", 0) }));
}

const incomplete =
	"Named collection of connection parameters is missing some of the parameters and no other dictionary parameters are added";

function postgresServers(options: Options, main: RemoteAddress, database: string): PostgresServer[] {
	return replicasOf(options, (one) => {
		const host = one.text("host", main.host);
		const port = one.number("port", main.port);
		const user = one.text("user", main.user);
		const password = one.text("password", main.password);
		if (one !== options && !(host && port && user && password)) throw new DbError("BAD_ARGUMENTS", incomplete);
		return { host, port, user, password, database };
	});
}

/** Servers as the options of a dictionary name them. Without a user, a password or a port there is no guess. */
function mySqlServers(options: Options, database: string): MySqlServer[] {
	return replicasOf(options, (one) => {
		const host = one.text("host");
		const [user, password] = ["user", "password"].map((name) => (one.has(name) ? one : options).text(name)) as [string, string];
		const has = (name: string): boolean => one.has(name) || options.has(name);
		if (!has("port") && !has("socket")) throw new SystemError(0, "Exception: mysqlxx::Pool configuration: expected port or socket");
		const port = (one.has("port") ? one : options).number("port", 0);
		// They make no difference to a dictionary, but have to be right.
		for (const name of ["enable_local_infile", "opt_reconnect"]) one.flag(name, options.flag(name, false));
		return {
			...{ host, port, user, password, database: one.text("db", database) },
			socket: (one.has("socket") ? one : options).text("socket", ""),
			connectTimeout: one.number("connect_timeout", 60) * 1000,
			timeout: one.number("rw_timeout", 1800) * 1000,
		};
	});
}

/** The same for a named collection. */
function mySqlServersOf(options: Options, database: string, most: number): MySqlServer[] {
	const text = (...names: string[]): string => options.text(names.find((name) => options.has(name)) ?? "", "");
	const list = text("addresses_expr");
	const addresses = list ? databaseAddresses(list, most, 3306) : [{ host: text("host", "hostname"), port: options.number("port") }];
	const [user, password] = [text("user", "username"), text("password")];
	return addresses.map((address) => ({ ...address, user, password, database, priority: 0 }));
}

function openMySql(options: Options, isNamed: boolean, database: string, args: SourceArguments): DatabaseLink {
	const { engine } = args;
	const { sourceOptions: own } = args.config;
	const [closes, shares] = ["close_connection", "share_connection"].map((name) => own.flag(name, false));
	const kept = { closes: closes! || shares!, retries: own.flag("fail_on_connection_loss", false) ? 1 : 3 };
	const unused = ["ssl_ca", "ssl_cert", "ssl_key"].filter((name) => options.has(name));
	if (unused.length > 0) {
		// Proton takes them too, and then encrypts as it does without them.
		engine.log("warning", "MySQLDictionarySource", `The certificate of the server is not checked, ${unused.join(", ")} have no effect`);
	}
	if (isNamed) {
		const servers = mySqlServersOf(options, database, engine.settings.number("glob_expansion_max_elements"));
		const times = {
			connect_timeout: engine.settings.number("external_storage_connect_timeout_sec"),
			read_write_timeout: engine.settings.number("external_storage_rw_timeout_sec"),
		};
		const given = mySqlSettings.flatMap((name): SettingChange[] =>
			options.has(name) ? [{ name, value: { type: "string", value: options.text(name) } }] : [],
		);
		return linkMySql(servers, { ...poolOptions(given, times), ...kept }, args);
	}
	options.flag("background_reconnect", false);
	const pool = { size: DEFAULT_POOL_SIZE, patience: Number.POSITIVE_INFINITY, connectTimeout: 60_000, timeout: 1_800_000 };
	return linkMySql(mySqlServers(options, database), { ...pool, ...kept }, args);
}

const isLoopback = (host: string): boolean => host === "localhost" || host === "::1" || /^127\.[01]\.[01]\.[01]$/.test(host);

/** PostgreSQL has the database in the connection. The name of a table can bring its schema along. */
function postgresPlace(place: QuerySource): QuerySource {
	const { schema, table } = place;
	if (schema || !table) return { ...place, database: "" };
	const parts = table.split(".");
	if (parts.length > 2 || parts.includes("")) throw new DbError("SYNTAX_ERROR", `Invalid qualified name: ${table}`);
	return { ...place, database: "", schema: parts.length === 2 ? parts[0]! : "", table: parts.at(-1)! };
}

/** Whether an address is that of this server. */
function isHere({ host, port }: RemoteAddress, { engine, config }: SourceArguments): boolean {
	const own = engine.services.server?.tcpPort;
	if (!isLoopback(host)) return false;
	return port === own || !config.sourceOptions.has("port") || (own === undefined && !engine.remotes);
}

/** Runs queries as a user of this server. */
async function linkHere({ user, password }: RemoteAddress, { engine, config }: SourceArguments): Promise<DatabaseLink> {
	const session = (await engine.logIn?.(user, password)) ?? new Session(engine, user, { interface: "background" });
	for (const [name, value] of config.sourceSettings) session.settings.set(name, value);
	session.settings.set("query_mode", "table");
	return { run: runHere(() => new QueryContext(session).child()) };
}

/** Asks another server of the same kind as this one. */
function linkRemote(address: RemoteAddress, database: string, isSecure: boolean, quotaKey: string, args: SourceArguments): DatabaseLink {
	const { engine, config } = args;
	const settings = engine.settings.clone();
	for (const [name, value] of config.sourceSettings) settings.set(name, value);
	const remote: RemoteDatabase = { kind: "timeplus", addresses: [address], database, isSecure, quotaKey, settings };
	return {
		run: (query, header) => whileExecuting("Remote", requireRemote(engine.remotes, remote).query(remote, query, header)),
	};
}

async function openDatabase(kind: KindName, args: SourceArguments): Promise<QueryDictionarySource> {
	const { config, structure, engine } = args;
	const { sourceOptions, database: ownDatabase } = config;
	const { label, table: tableOption, database: databaseOptions, defaults, style, collection }: DatabaseKind = kinds[kind];
	const isNamed = sourceOptions.text("name", "") !== "";
	const isCollection = isNamed && collection !== undefined;
	const options = isCollection ? inCollection(sourceOptions, collection, engine) : sourceOptions;
	if (!isCollection) checkNames(options, kinds[kind]);
	const isSecure = options.flag("secure", false);
	const connection = new Connection(options, engine.namedCollections, defaults !== undefined);
	const main: RemoteAddress = {
		host: connection.text("host", defaults?.host),
		port: connection.number("port", (defaults && (isSecure ? SECURE_PORT : defaults.port)) ?? 0),
		user: connection.text("user", defaults?.user),
		password: connection.text("password"),
		priority: 0,
	};
	const place = {
		database: connection.text(kind === "mysql" && isNamed ? ["database", "db"] : databaseOptions, defaults ? ownDatabase : ""),
		schema: connection.text("schema"),
		table: connection.text(isNamed ? "table" : tableOption),
		query: options.text("query", ""),
		where: options.text("where", ""),
	};
	if (defaults) connection.check(main, place.table);
	if (defaults && config.name === `${place.database}.${place.table}`) {
		throw new DbError("BAD_ARGUMENTS", `${kind === "timeplus" ? "Timeplus" : "ClickHouse"}DictionarySource stream cannot be dictionary`);
	}

	const link = async (): Promise<DatabaseLink> => {
		if (kind === "clickhouse") return linkClickHouse(main, place.database, isSecure, args);
		if (kind === "postgresql") {
			// Servers that do not answer are asked again at each query, with or without it.
			options.flag("background_reconnect", false);
			return linkPostgres(postgresServers(options, main, place.database), args);
		}
		if (kind === "timeplus") {
			return isHere(main, args) ? linkHere(main, args) : linkRemote(main, place.database, isSecure, connection.text("quota_key"), args);
		}
		return openMySql(options, isNamed, place.database, args);
	};
	const { run, close } = await link();
	try {
		if (kind === "mysql" && !place.table && !place.query) {
			throw new DbError("UNSUPPORTED_METHOD", "MySQL dictionary source configuration must contain table or query field");
		}
		return new QueryDictionarySource({
			description: `${label}: ${place.database}.${place.table}${place.where && `, where: ${place.where}`}`,
			structure,
			builder: new QueryBuilder(structure, kind === "postgresql" ? postgresPlace(place) : { ...place, schema: "" }, style),
			run,
			close,
			invalidateQuery: options.text("invalidate_query", ""),
			updateField: options.text("update_field", ""),
			updateLag: options.number("update_lag", 1),
			timeZone: engine.timeZone,
			...(kind === "clickhouse" && options.flag("final", false) && { suffix: " FINAL " }),
		});
	} catch (error) {
		close?.();
		throw error;
	}
}

for (const kind of Object.keys(kinds) as KindName[]) registerSource(kind, (args) => openDatabase(kind, args));
