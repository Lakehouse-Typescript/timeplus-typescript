import type { ByteString } from "../../../common/bstr.ts";
import { DbError, toDbError } from "../../../common/errors.ts";
import { valueFromConstant, valueFromText } from "../../../common/setting-values.ts";
import { awsCredentials, googleAuthorization, roleCredentials } from "../../../connectors/s3/credentials.ts";
import { parseS3Url } from "../../../connectors/s3/location.ts";
import { evaluateLiteral } from "../../../interpreter/constant.ts";
import type { Engine, QueryContext } from "../../../interpreter/context.ts";
import { settingText } from "../../../interpreter/setting-changes.ts";
import type { CreateQuery, LiteralValue, SettingChange } from "../../../parser/ast.ts";
import { parseTypeNode } from "../../../types/index.ts";
import { backgroundContext } from "../../background-context.ts";
import type { DatabaseChanges } from "../../catalog.ts";
import { ColumnsDescription } from "../../columns.ts";
import { checkUrl } from "../../http.ts";
import { metadataOf } from "../../rows-table.ts";
import type { Table } from "../../table.ts";
import { RemoteDatabase, registerDatabaseEngine } from "../database.ts";
import { streamSettings } from "../settings.ts";
import { RestCatalog, type TablePath } from "./catalog.ts";
import { writeJson } from "./json.ts";
import type { TableMetadata } from "./metadata.ts";
import { type IcebergHome, IcebergStream } from "./table.ts";

/** `CREATE DATABASE … ENGINE = Iceberg('address of the catalog')`: a namespace of a catalog with its tables. */

const wrong = (message: string): DbError => new DbError("BAD_ARGUMENTS", message);
const invalid = (message: string): DbError => new DbError("INVALID_SETTING_VALUE", message);
const unsupported = (what: string): DbError => new DbError("UNSUPPORTED", `${what} not supported in Iceberg database`);
const missing = (what: string): DbError => new DbError("NOT_IMPLEMENTED", what);

/** The settings, with their values if a query does not have them. A default of 0 or 1 makes a flag. */
const defaults = {
	catalog_type: "rest",
	catalog_credential: "",
	use_environment_credentials: "1",
	role_arn: "",
	role_session_name: "",
	auth_scope: "PRINCIPAL_ROLE:ALL",
	oauth_server_uri: "",
	warehouse: "",
	auth_header: "",
	rest_catalog_uri: "",
	rest_catalog_sigv4_enabled: "0",
	rest_catalog_signing_region: "",
	rest_catalog_signing_name: "",
	storage_endpoint: "",
	vended_credentials: "0",
	storage_credential: "",
	credential: "",
	project_id: "",
	auth_type: "",
	auth_service_account: "default",
	auth_metadata_service: "metadata.google.internal",
	auth_request_token_path: "computeMetadata/v1/instance/service-accounts",
};
type DatabaseSettings = Record<keyof typeof defaults, string>;

function settingValue(isFlag: boolean, value: LiteralValue): string {
	const type = isFlag ? "Bool" : "String";
	switch (value.type) {
		case "null":
			return valueFromConstant(type, { type: "null", value: undefined });
		case "bool":
		case "uint64":
		case "int64":
		case "float64":
			return valueFromConstant(type, value);
		default:
			return valueFromText(type, settingText(value));
	}
}

function readSettings(changes: readonly SettingChange[]): DatabaseSettings {
	const settings = { ...defaults };
	for (const { name, value } of changes) {
		if (!Object.hasOwn(defaults, name)) {
			throw new DbError("UNKNOWN_SETTING", `Unknown setting ${name}: for database engine Iceberg`);
		}
		const key = name as keyof typeof defaults;
		settings[key] = settingValue(/^[01]$/.test(defaults[key]), value);
	}
	const { catalog_type: type } = settings;
	if (type !== "rest") throw wrong(`Unexpected value of IcebergCatalogType: '${type}'. Must be one of ['rest']`);
	return settings;
}

/** The setting `credential` is for both the catalog and the files. */
function checkSettings(settings: DatabaseSettings): void {
	if (settings.warehouse === "") {
		throw invalid("`warehouse` setting cannot be empty. Please specify 'SETTINGS warehouse=<warehouse_name>' in the CREATE DATABASE query");
	}
	for (const name of ["catalog_credential", "storage_credential", "credential"] as const) {
		const value = settings[name];
		if (value === "") continue;
		const alone = (other: string): DbError => invalid(`\`${other}\` and \`${name}\` settings should not be used at the same time`);
		if (name !== "credential" && settings.credential !== "") throw alone("credential");
		if (name === "storage_credential" && settings.vended_credentials === "1") throw alone("vended_credentials");
		if (value !== "gcp_oauth" && !value.includes(":")) {
			throw invalid(`Unexpected format of ${name}: expected username and password separated by \`:\``);
		}
	}
}

/** Takes `name:password` apart. */
function keysOf(credential: string): { accessKey: string; secretKey: string } | undefined {
	if (credential === "") return undefined;
	const colon = credential.indexOf(":");
	return colon < 0
		? { accessKey: credential, secretKey: credential }
		: { accessKey: credential.slice(0, colon), secretKey: credential.slice(colon + 1) };
}

const isGoogle = ({ auth_type: type }: DatabaseSettings): boolean => type === "gcp_oauth";

function openCatalog(url: string, settings: DatabaseSettings, engine: Engine): Promise<RestCatalog> {
	const { host, web } = engine;
	const log = (message: string): void => engine.log("error", "RestCatalog", message);
	const { fetch } = isGoogle(settings) || settings.rest_catalog_sigv4_enabled === "1" ? checkUrl(web, url) : { fetch: globalThis.fetch };
	const keys = keysOf(settings.catalog_credential || settings.credential);
	const usesEnvironment = settings.role_arn !== "" || settings.use_environment_credentials === "1";
	const own = keys ? async () => keys : awsCredentials({ fetch, host, usesEnvironment, log });
	const region = settings.rest_catalog_signing_region;
	const role = { name: settings.role_arn, session: settings.role_session_name, region };
	return RestCatalog.open({
		web,
		settings: engine.settings,
		url,
		warehouse: settings.warehouse,
		authHeader: settings.auth_header,
		...(settings.rest_catalog_sigv4_enabled === "1" && {
			signing: {
				credentials: role.name === "" ? own : roleCredentials(own, role, { fetch, host, log }),
				region,
				service: settings.rest_catalog_signing_name,
			},
		}),
		...(isGoogle(settings) && {
			google: {
				authorization: googleAuthorization({
					fetch,
					account: settings.auth_service_account,
					service: settings.auth_metadata_service,
					path: settings.auth_request_token_path,
					kind: "GCP OAuth",
				}),
				project: settings.project_id,
			},
		}),
		asksForKeys: settings.vended_credentials === "1",
		log,
	});
}

/** What a definition is called in errors, if there cannot be such a thing here. */
function kindOf({ object, storage }: CreateQuery): string | undefined {
	switch (object) {
		case "view":
		case "materialized_view":
			return "Views are";
		case "scheduled_materialized_view":
			return "Scheduled Materialized View is";
		case "dictionary":
			return "Dictionary is";
		case "random_stream":
			return "Random stream is";
		case "external_table":
			return "External streams are";
		case "external_stream": {
			const type = storage?.settings?.find(({ name }) => name === "type")?.value;
			return type?.type === "string" && type.value === "iceberg" ? undefined : "External streams are";
		}
		default:
			return undefined;
	}
}

class IcebergDatabase extends RemoteDatabase {
	readonly engine = "Iceberg";
	readonly home: IcebergHome;
	readonly #settings: DatabaseSettings;
	readonly #url: string;
	readonly #engine: Engine;
	/** Undefined while the catalog has not been reached. */
	#catalog: Promise<RestCatalog> | undefined;
	/** What each table was made from. */
	readonly #made = new WeakMap<Table, string>();

	constructor(definition: CreateQuery, engine: Engine) {
		super(definition);
		this.#engine = engine;
		const storage = definition.storage!;
		const { args } = storage.engine!;
		if (args.length === 0) throw wrong("Engine `Iceberg` must have arguments");
		for (const [i, argument] of args.entries()) {
			const isName = argument.kind === "identifier";
			const value: LiteralValue = isName
				? { type: "string", value: argument.parts.join(".") }
				: evaluateLiteral(argument, backgroundContext(engine));
			args[i] = { kind: "literal", value };
		}
		const [url] = args as { value: LiteralValue }[];
		if (url!.value.type !== "string") throw new DbError("BAD_GET", `Bad get: has ${url!.value.type}, requested String`);
		this.#url = url!.value.value;
		this.#settings = readSettings(storage.settings ?? []);
		this.home = {
			catalog: () => this.#reach(),
			pathOf: (name) => this.#pathOf(name),
			givesKeys: this.#settings.vended_credentials === "1",
		};
	}

	async open(_context: QueryContext, isNew: boolean): Promise<void> {
		if (!isNew) return;
		try {
			checkSettings(this.#settings);
			const catalog = await this.#reach();
			if (await catalog.hasNamespace(this.name)) return;
			throw new DbError("UNKNOWN_DATABASE", `Namespace ${this.name} does not exist in the catalog`);
		} catch (error) {
			const reason = toDbError(error).display();
			throw new DbError("CANNOT_CREATE_DATABASE", `Cannot create Iceberg database, because ${reason},`);
		}
	}

	#reach(): Promise<RestCatalog> {
		if (!this.#catalog) {
			const catalog = openCatalog(this.#url, this.#settings, this.#engine);
			this.#catalog = catalog;
			catalog.catch(() => {
				this.#catalog = undefined;
			});
		}
		return this.#catalog;
	}

	/** `a.b.name` is the table `name` in the namespace `a.b` of the one that the database stands for. */
	#pathOf(name: ByteString): TablePath {
		const point = name.lastIndexOf(".");
		return point < 0 ? { namespace: this.name, name } : { namespace: `${this.name}.${name.slice(0, point)}`, name: name.slice(point + 1) };
	}

	/** Settings of a table here, as a query would have them. */
	#settingsFor(endpoint: string): SettingChange[] {
		const settings = this.#settings;
		const keys = keysOf(settings.credential || settings.storage_credential);
		const text = (name: string, value: string): SettingChange => ({ name, value: { type: "string", value } });
		return [
			text("type", "iceberg"),
			text("iceberg_storage_endpoint", endpoint),
			...(keys ? [text("access_key_id", keys.accessKey), text("secret_access_key", keys.secretKey)] : []),
			...(isGoogle(settings)
				? [
						text("http_client", "gcp_oauth"),
						text("service_account", settings.auth_service_account),
						text("metadata_service", settings.auth_metadata_service),
						text("request_token_path", settings.auth_request_token_path),
					]
				: []),
			text("role_arn", settings.role_arn),
			text("role_session_name", settings.role_session_name),
			{ name: "use_environment_credentials", value: { type: "bool", value: settings.use_environment_credentials === "1" } },
		];
	}

	#makeTable(name: ByteString, { columns, location }: TableMetadata, context: QueryContext): Table {
		const settings = streamSettings(this.#settingsFor(this.#settings.storage_endpoint || `${location}/`), context);
		const metadata = metadataOf(ColumnsDescription.of(columns));
		const table = new IcebergStream({ id: { database: this.name, name }, metadata, settings, context }, this.home);
		table.definition = {
			kind: "create",
			object: "stream",
			database: this.name,
			table: name,
			columns: {
				kind: "columns_definition",
				columns: columns.map(({ name: column, type }) => ({ kind: "column", name: column, type: parseTypeNode(type.name) })),
			},
		};
		return table;
	}

	async #fetchTable(catalog: RestCatalog, name: ByteString, context: QueryContext): Promise<void> {
		const found = await catalog.findTable(this.#pathOf(name));
		if (!found) {
			this.tables.delete(name);
			return;
		}
		const old = this.tables.get(name);
		const made = writeJson([found.schema, found.location]);
		if (old && this.#made.get(old) === made) return;
		const table = this.#makeTable(name, found, context);
		this.#made.set(table, made);
		this.tables.set(name, table);
	}

	async fetch(names: ReadonlySet<string> | undefined, context: QueryContext): Promise<void> {
		if (names) {
			const catalog = await this.#reach();
			await Promise.all(Array.from(names, (name) => this.#fetchTable(catalog, name, context)));
			return;
		}
		try {
			const catalog = await this.#reach();
			const all = await catalog.tableNames(this.name);
			const listed = new Set(all);
			for (const name of this.tables.keys()) if (!listed.has(name)) this.tables.delete(name);
			const next = all.values();
			const work = async (): Promise<void> => {
				for (const name of next) await this.#fetchTable(catalog, name, context);
			};
			await Promise.all(Array.from({ length: 8 }, work));
		} catch (error) {
			if (!context.settings.bool("get_tables_ignore_error")) throw error;
			this.#engine.log("error", `DatabaseIceberg(${this.name})`, toDbError(error).display());
			this.tables.clear();
		}
	}

	readonly changes: DatabaseChanges = {
		hasUuids: false,
		configure: (query) => {
			query.object = "external_stream";
			query.storage ??= { kind: "storage" };
			const own = this.#settingsFor(this.#settings.storage_endpoint);
			const names = new Set(own.map(({ name }) => name));
			query.storage.settings = [...(query.storage.settings ?? []).filter(({ name }) => !names.has(name)), ...own];
			return true;
		},
		dataPath: () => "",
		definitionPath: () => "",
		savedDefinition: (name) => {
			const definition = this.tables.get(name)?.definition;
			if (definition) return definition;
			throw new DbError("UNKNOWN_STREAM", `Stream ${this.name}.${name} doesn't exist`);
		},
		checkName: () => {},
		add: async (table) => {
			const kind = kindOf(table.definition!);
			if (kind) throw unsupported(kind);
			const { name } = table.id;
			const { bucket } = parseS3Url(this.#settings.storage_endpoint);
			const catalog = await this.#reach();
			await catalog.createTable(this.#pathOf(name), `s3://${bucket}/${name}`, table.metadata.columns.physical);
			await this.#fetchTable(catalog, name, backgroundContext(this.#engine));
		},
		detach: (_, permanently) => {
			throw missing(`There is no DETACH TABLE${permanently ? " PERMANENTLY" : ""} query for DatabaseIceberg`);
		},
		remove: async (name) => {
			await (await this.#reach()).deleteTable(this.#pathOf(name));
			this.tables.delete(name);
		},
		rename: () => {
			throw missing("Iceberg: renameTable() is not supported");
		},
		save: () => {},
	};
}

registerDatabaseEngine("Iceberg", (definition, engine) => new IcebergDatabase(definition, engine));
