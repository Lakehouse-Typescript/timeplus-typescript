import { DbError } from "../../common/errors.ts";
import { QueryContext, Session } from "../../interpreter/context.ts";
import type { NamedCollections } from "../../storage/named-collections.ts";
import type { Options } from "../config.ts";
import { QueryBuilder, type QuerySource } from "../query-builder.ts";
import { QueryDictionarySource, type RunQuery, runHere } from "./queries.ts";
import { registerSource } from "./registry.ts";
import { type RemoteAddress, type RemoteDatabase, type RemoteKind, requireRemote } from "./remote.ts";
import type { SourceArguments } from "./source.ts";

const words = (text: string): ReadonlySet<string> => new Set(text.split(" "));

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
	readonly quote?: (name: string) => string;
}

const common = "host port user password db database update_field update_lag invalidate_query query where name";

const kinds: Readonly<Record<RemoteKind, DatabaseKind>> = {
	timeplus: {
		label: "timeplus",
		options: words(`${common.replace("database ", "")} quota_key stream secure`),
		table: "stream",
		database: ["db"],
		defaults: { host: "localhost", port: 8463, user: "default" },
	},
	clickhouse: {
		label: "clickhouse",
		options: words(`${common} quota_key table secure final`),
		table: "table",
		database: ["db"],
		defaults: { host: "localhost", port: 8463, user: "default" },
	},
	mysql: { label: "MySQL", table: "table", database: ["db"] },
	postgresql: {
		label: "PostgreSQL",
		options: words(`${common} table schema background_reconnect priority`),
		replicas: true,
		table: "table",
		database: ["database", "db"],
		quote: (name) => `"${name.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`,
	},
};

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

	constructor(options: Options, collections: NamedCollections) {
		this.#options = options;
		const name = options.text("name", "");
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

const incomplete =
	"Named collection of connection parameters is missing some of the parameters and no other dictionary parameters are added";

function replicasOf(options: Options, main: RemoteAddress): RemoteAddress[] {
	const replicas = options.inner("replica").map((one) => {
		const address = {
			host: one.text("host", main.host),
			port: one.number("port", main.port),
			user: one.text("user", main.user),
			password: one.text("password", main.password),
			priority: one.number("priority", 0),
		};
		if (!address.host || !address.port || !address.user || !address.password) throw new DbError("BAD_ARGUMENTS", incomplete);
		return address;
	});
	return replicas.length > 0 ? replicas.sort((a, b) => a.priority - b.priority) : [main];
}

const isLoopback = (host: string): boolean => host === "localhost" || host === "::1" || /^127\.[01]\.[01]\.[01]$/.test(host);

/** Whether an address is that of this server. */
function isHere({ host, port }: RemoteAddress, { engine, config }: SourceArguments): boolean {
	const own = engine.services.server?.tcpPort;
	return isLoopback(host) && (own === undefined || port === own || !config.sourceOptions.has("port"));
}

/** Runs queries as a user of this server. */
async function runAs({ user, password }: RemoteAddress, { engine, config }: SourceArguments): Promise<RunQuery> {
	const session = (await engine.logIn?.(user, password)) ?? new Session(engine, user, { interface: "background" });
	for (const [name, value] of config.sourceSettings) session.settings.set(name, value);
	session.settings.set("query_mode", "table");
	return runHere(() => new QueryContext(session).child());
}

async function openDatabase(kind: RemoteKind, args: SourceArguments): Promise<QueryDictionarySource> {
	const { config, structure, engine } = args;
	const { sourceOptions: options, sourceSettings, database: ownDatabase } = config;
	const { label, table: tableOption, database: databaseOptions, defaults, quote } = kinds[kind];
	checkNames(options, kinds[kind]);
	const isSecure = options.flag("secure", false);
	const connection = new Connection(options, engine.namedCollections);
	const main: RemoteAddress = {
		host: connection.text("host", defaults?.host),
		port: connection.number("port", (defaults && (isSecure ? SECURE_PORT : defaults.port)) ?? 0),
		user: connection.text("user", defaults?.user),
		password: connection.text("password"),
		priority: 0,
	};
	const place: QuerySource = {
		database: connection.text(databaseOptions, defaults ? ownDatabase : ""),
		schema: connection.text("schema"),
		table: connection.text(options.has("name") ? "table" : tableOption),
		query: options.text("query", ""),
		where: options.text("where", ""),
	};
	connection.check(main, place.table);
	if (defaults && config.name === `${place.database}.${place.table}`) {
		throw new DbError("BAD_ARGUMENTS", `${kind === "timeplus" ? "Timeplus" : "ClickHouse"}DictionarySource stream cannot be dictionary`);
	}
	if (kind === "mysql" && !place.table && !place.query) {
		throw new DbError("UNSUPPORTED_METHOD", "MySQL dictionary source configuration must contain table or query field");
	}
	const builder = new QueryBuilder(structure, place, quote);

	let run: RunQuery;
	if (kind === "timeplus" && isHere(main, args)) run = await runAs(main, args);
	else {
		const settings = engine.settings.clone();
		for (const [name, value] of sourceSettings) settings.set(name, value);
		const remote: RemoteDatabase = {
			kind,
			addresses: replicasOf(options, main),
			database: place.database,
			isSecure,
			quotaKey: connection.text("quota_key"),
			settings,
		};
		run = (query, header) => requireRemote(engine.remotes, remote).query(remote, query, header);
	}
	return new QueryDictionarySource({
		description: `${label}: ${place.database}.${place.table}${place.where && `, where: ${place.where}`}`,
		structure,
		builder,
		run,
		invalidateQuery: options.text("invalidate_query", ""),
		updateField: options.text("update_field", ""),
		updateLag: options.number("update_lag", 1),
		timeZone: engine.timeZone,
		...(kind === "clickhouse" && options.flag("final", false) && { suffix: " FINAL " }),
	});
}

for (const kind of Object.keys(kinds) as RemoteKind[]) registerSource(kind, (args) => openDatabase(kind, args));
