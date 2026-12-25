import type { NameAndType } from "../../../common/block.ts";
import { DbError } from "../../../common/errors.ts";
import { MongoClient } from "../../../connectors/mongodb/client.ts";
import { MongoUri } from "../../../connectors/mongodb/uri.ts";
import type { QueryContext } from "../../../interpreter/context.ts";
import type { AlterCommand, Expression } from "../../../parser/ast.ts";
import type { PlanStep } from "../../../processors/plan.ts";
import { checkKeys, collectionOf } from "../../collection-arguments.ts";
import { textArgument } from "../../engines/file.ts";
import { plainMetadata } from "../../engines/plain-metadata.ts";
import { registerTableEngine } from "../../engines/registry.ts";
import type { NamedCollection } from "../../named-collections.ts";
import { pickColumns, readWithSources } from "../../rows-table.ts";
import { type ReadRequest, type Sink, Table, type TableId, type TableMetadata } from "../../table.ts";
import { networkOf } from "../databases/network.ts";
import { ExternalTable, type ExternalTableArguments, registerExternalTableType } from "../table.ts";
import { mongoFailure } from "./failure.ts";
import { findFor, type MongoPlace } from "./query.ts";
import { MongoSource } from "./read.ts";
import { MongoSink } from "./write.ts";

/** Collections of MongoDB as tables: `CREATE EXTERNAL TABLE … SETTINGS type = 'mongodb'` and the engine `MongoDB(…)`. */

interface Collection extends MongoPlace {
	readonly uri: MongoUri;
}

const usage =
	"Incorrect number of arguments. Example usage: MongoDB('host:port', 'database', 'collection', 'user', 'password'[, options[, oid_columns]]) or MongoDB('uri', 'collection'[, oid columns]).";

function readUri(text: string): MongoUri {
	try {
		return new MongoUri(text);
	} catch (error) {
		throw mongoFailure(error, "query_exception");
	}
}

interface UriParts {
	readonly address: string;
	readonly user: string;
	readonly password: string;
	readonly database: string;
	readonly options: string;
}

/** Only the password may have any characters. */
function uriOf({ address, user, password, database, options }: UriParts): MongoUri {
	const escaped = password.replace(/[^\w.~-]/g, (char) => `%${char.charCodeAt(0).toString(16).padStart(2, "0")}`);
	return readUri(`mongodb://${user && `${user}:${escaped}@`}${address}/${database}?${options}`);
}

/** Names of columns, `_id` if there are none. */
const oidColumnsOf = (names: string): ReadonlySet<string> => new Set(names === "" ? ["_id"] : names.split(","));

function read(collection: Collection, table: Table, request: ReadRequest): PlanStep {
	const { context } = request;
	const header = pickColumns(table, request.columns);
	const find = findFor(collection, table.metadata.columns, request);
	const open = (): MongoClient => new MongoClient(networkOf(context, "MongoDB"), collection.uri);
	const source = (): MongoSource => new MongoSource(open, { header, find, maxRows: request.maxBlockSize, timeZone: context.timeZone });
	return readWithSources(table, request, header, source, { processor: "MongoDB" });
}

/** Documents get only the values that a statement gives. */
function write({ uri, ...place }: Collection, table: Table, context: QueryContext, names?: readonly string[]): Sink {
	const { columns } = table.metadata;
	const header: NameAndType[] = pickColumns(table, names ?? columns.physical.map(({ name }) => name));
	return new MongoSink(() => new MongoClient(networkOf(context, "MongoDB"), uri), { header, ...place });
}

class MongoExternalTable extends ExternalTable {
	readonly #collection: Collection;

	constructor(given: ExternalTableArguments) {
		super(given);
		const { settings } = this;
		let uri: MongoUri;
		if (settings.string("uri") !== "") uri = readUri(settings.string("uri"));
		else {
			const [address, database] = [settings.string("address"), settings.string("database")];
			if (address === "" || database === "") {
				throw new DbError("BAD_ARGUMENTS", "Neither MongoDB uri nor address/database is specified.");
			}
			const [user, password] = [settings.string("user"), settings.string("password")];
			uri = uriOf({ address, database, user, password, options: settings.string("connection_options") });
		}
		const collection = settings.string("collection");
		if (collection === "") throw new DbError("BAD_ARGUMENTS", "MongoDB collection is not specified.");
		// Documents can all be different, so that there is nothing to take the columns from.
		if (this.metadata.columns.size === 0) throw new DbError("EMPTY_LIST_OF_COLUMNS_PASSED", "Empty list of columns passed.");
		this.#collection = { uri, collection, oidColumns: oidColumnsOf(settings.string("oid_columns")) };
	}

	override read(request: ReadRequest): PlanStep {
		return read(this.#collection, this, request);
	}

	override leavesOutColumns(): boolean {
		return true;
	}

	override async write(context: QueryContext, names?: readonly string[]): Promise<Sink> {
		return write(this.#collection, this, context, names);
	}
}

registerExternalTableType("mongodb", { create: (given) => new MongoExternalTable(given) });

class MongoTable extends Table {
	readonly engine = "MongoDB";
	readonly #collection: Collection;

	constructor(id: TableId, metadata: TableMetadata, collection: Collection) {
		super(id, metadata);
		this.#collection = collection;
	}

	override read(request: ReadRequest): PlanStep {
		return read(this.#collection, this, request);
	}

	override leavesOutColumns(): boolean {
		return true;
	}

	override async write(context: QueryContext, names?: readonly string[]): Promise<Sink> {
		return write(this.#collection, this, context, names);
	}

	override async checkAlter(commands: readonly AlterCommand[]): Promise<void> {
		this.allowOnly(commands, ({ kind }) => kind === "modify_comment");
	}
}

function fromNamedCollection(given: NamedCollection): Collection {
	const text = (key: string): string => given.get(key) ?? "";
	const place = { collection: text("collection"), oidColumns: oidColumnsOf(text("oid_columns")) };
	if (given.get("uri") !== undefined) {
		checkKeys(given, { required: ["uri", "collection"], optional: ["oid_columns"] });
		return { uri: readUri(text("uri")), ...place };
	}
	const required = ["host", "port", "user", "password", "database", "collection"];
	checkKeys(given, { required, optional: ["options", "oid_columns"] });
	const [user, password, database, options] = [text("user"), text("password"), text("database"), text("options")];
	return { uri: uriOf({ address: `${text("host")}:${text("port")}`, user, password, database, options }), ...place };
}

/** `host:port`, where the port may be left out. */
function checkedAddress(address: string): string {
	if (address === "") throw new DbError("BAD_ARGUMENTS", "Empty address passed to function parseAddress");
	const [, host = address, port] = /^(\[[^\]]*\]|[^:]*):(.*)$/s.exec(address) ?? [];
	if (port === undefined) return `${address}:27017`;
	if (!/^\d+$/.test(port) || Number(port) > 65535) {
		throw new DbError("BAD_ARGUMENTS", `Illegal port passed to function parseAddress: ${port}`);
	}
	return `${host}:${port}`;
}

async function fromArguments(args: Expression[], context: QueryContext): Promise<Collection> {
	const text = async (i: number, name: string): Promise<string> => (i < args.length ? textArgument(args, i, name, context) : "");
	if (args.length === 2 || args.length === 3) {
		const collection = await text(1, "database");
		const uri = readUri(await text(0, "host"));
		return { uri, collection, oidColumns: oidColumnsOf(await text(2, "oid_columns")) };
	}
	if (args.length < 5 || args.length > 7) throw new DbError("NUMBER_OF_ARGUMENTS_DOESNT_MATCH", usage);
	const collection = await text(2, "collection");
	const [options, user, password] = [await text(5, "options"), await text(3, "user"), await text(4, "password")];
	const address = checkedAddress(await text(0, "host:port"));
	const uri = uriOf({ address, user, password, database: await text(1, "database"), options });
	return { uri, collection, oidColumns: oidColumnsOf(await text(6, "oid_columns")) };
}

registerTableEngine("MongoDB", {
	features: {},
	async create(given) {
		const { args, id, context } = given;
		const named = await collectionOf(args, context);
		return new MongoTable(id, plainMetadata(given), named ? fromNamedCollection(named) : await fromArguments(args, context));
	},
});
