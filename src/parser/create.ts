import { DbError } from "../common/errors.ts";
import type { CreateObject, CreateQuery, Identifier, StorageDefinition, TableName, TableOverride } from "./ast.ts";
import { databaseStorageRule, parseColumnsInBrackets, parseComment, parseKeys, storageRule, ttlListRule } from "./columns.ts";
import { attributesRule, dictionaryRule } from "./dictionaries.ts";
import { nameOrParameterRule, nameRule, parseUuidText, plainTableNameRule, tableNameRule, toTarget } from "./identifiers.ts";
import { call } from "./intervals.ts";
import { Token } from "./lexer.ts";
import { stringRule } from "./literals.ts";
import { attempt, firstOf, keyword, type Parser, parseMany, type Rule, rule } from "./parser.ts";
import { selectUnionRule } from "./select.ts";
import { settingsListRule } from "./settings.ts";
import { callRule } from "./simple-expressions.ts";

/** `CREATE` and `ATTACH` of streams, views, dictionaries and databases. */

const CREATE = keyword("CREATE");
const ATTACH = keyword("ATTACH");
const TEMPORARY = keyword("TEMPORARY");
const EXTERNAL = keyword("EXTERNAL");
const RANDOM = keyword("RANDOM");
const NULL = keyword("NULL");
const INPUT = keyword("INPUT");
const STREAM = keyword("STREAM");
const IF_NOT_EXISTS = keyword("IF NOT EXISTS");
const OR_REPLACE = keyword("OR REPLACE");
const FROM = keyword("FROM");
const AS = keyword("AS");

/** Reads `CREATE` or `ATTACH` and gives the part of the node that both decide. */
function parseStart(parser: Parser): CreateQuery | undefined {
	if (parser.keyword(CREATE)) return { kind: "create", object: "stream" };
	return parser.keyword(ATTACH) ? { kind: "create", object: "stream", attach: true } : undefined;
}

function toTableName(identifier: Identifier): TableName {
	const { parameters, ...name } = toTarget(identifier);
	return name;
}

const kindsOfStreams = [
	[EXTERNAL, "external_stream"],
	[RANDOM, "random_stream"],
	[NULL, "null_stream"],
] as const satisfies readonly (readonly [unknown, CreateObject])[];

/** Reads `STREAM`, `EXTERNAL STREAM`, `INPUT` and the like. */
function parseStreamKind(parser: Parser, node: CreateQuery): boolean {
	if (parser.keyword(TEMPORARY, false)) node.temporary = true;
	const object = kindsOfStreams.find(([word]) => parser.keyword(word))?.[1];
	if (object) node.object = object;
	else if (parser.keyword(INPUT)) {
		node.object = "external_stream";
		node.input = true;
		parser.keyword(STREAM);
		return true;
	}
	return parser.keyword(STREAM);
}

/** Reads what follows the brackets with the columns. */
function parseBehindColumns(parser: Parser, node: CreateQuery): boolean {
	if (node.object === "external_stream") {
		const script = attempt(parser, () => (parser.keyword(AS) ? stringRule(parser) : undefined));
		if (script !== undefined) node.script = script;
	}
	const storage = storageRule(parser);
	if (storage) node.storage = storage;
	if (node.script !== undefined) {
		if (!storage) throw new DbError("BAD_ARGUMENTS", "SETTINGS is required in CREATE EXTERNAL STREAM.");
		return true;
	}
	if (storage) {
		if (!parser.keyword(AS)) return true;
		const select = selectUnionRule(parser);
		if (select) node.select = select;
		return select !== undefined;
	}
	if (node.temporary) return true;
	const asFunction = parser.keyword(AS) ? callRule(parser) : undefined;
	if (asFunction) node.asFunction = asFunction;
	return asFunction !== undefined;
}

/** Reads what follows a name without columns: a query, a table function or another stream. */
function parseWithoutColumns(parser: Parser, node: CreateQuery): boolean {
	const storage = storageRule(parser);
	if (storage) node.storage = storage;
	if (!parser.keyword(AS)) return storage !== undefined;
	const select = selectUnionRule(parser);
	if (select) {
		node.select = select;
		return true;
	}
	const asFunction = storage ? undefined : callRule(parser);
	if (asFunction) {
		node.asFunction = asFunction;
		return true;
	}
	const first = nameRule(parser);
	if (first === undefined) return false;
	const second = parser.token(Token.Dot) ? nameRule(parser) : null;
	if (second === undefined) return false;
	node.asTable = second === null ? { table: first } : { database: first, table: second };
	const late = storage ?? storageRule(parser);
	if (late) node.storage = late;
	return true;
}

export const createStreamRule: Rule<CreateQuery> = rule("CREATE STREAM or ATTACH STREAM query", (parser) => {
	const node = parseStart(parser);
	if (!node || !parseStreamKind(parser, node)) return undefined;
	if (parser.keyword(IF_NOT_EXISTS)) node.ifNotExists = true;
	const name = tableNameRule(parser);
	if (!name) return undefined;
	Object.assign(node, toTarget(name));
	if (node.attach && parser.keyword(FROM)) {
		const path = stringRule(parser);
		if (path === undefined) return undefined;
		node.attachFrom = path;
	}
	if (node.attach && node.attachFrom === undefined && (!parser.isValid() || parser.type === Token.Semicolon)) {
		const { temporary, input, ...rest } = node;
		return { ...rest, object: "stream", attachShort: true };
	}
	const columns = parseColumnsInBrackets(parser);
	if (columns === undefined) return undefined;
	if (columns) node.columns = columns;
	if (!(columns ? parseBehindColumns : parseWithoutColumns)(parser, node)) return undefined;
	const comment = parseComment(parser);
	if (comment !== undefined) node.comment = comment;
	const { storage } = node;
	if (storage?.engine?.name === "ExternalStream") node.object = "external_stream";
	if (columns?.primaryKey && storage) {
		if (storage.primaryKey) throw new DbError("BAD_ARGUMENTS", "Multiple primary keys are not allowed.");
		storage.primaryKey = columns.primaryKey;
	}
	return node;
});

const EXTERNAL_TABLE = keyword("EXTERNAL TABLE");

const createExternalTableRule: Rule<CreateQuery> = rule("CREATE EXTERNAL TABLE query", (parser) => {
	const node = parseStart(parser);
	if (!node) return undefined;
	const orReplace = !node.attach && parser.keyword(OR_REPLACE);
	if (!parser.keyword(EXTERNAL_TABLE)) return undefined;
	node.object = "external_table";
	if (!orReplace && parser.keyword(IF_NOT_EXISTS)) node.ifNotExists = true;
	const name = tableNameRule(parser);
	if (!name) return undefined;
	const { uuid, ...target } = toTarget(name);
	Object.assign(node, target, node.attach && uuid !== undefined && { uuid });
	const columns = parseColumnsInBrackets(parser);
	if (columns === undefined) return undefined;
	if (columns) node.columns = columns;
	if (parser.keyword(AS)) {
		const script = stringRule(parser);
		if (script === undefined) return undefined;
		node.script = script;
	}
	const storage = storageRule(parser);
	const fail = (message: string): never => {
		throw new DbError("BAD_ARGUMENTS", message);
	};
	if (!storage) return fail("Failed to parse SETTINGS in CREATE EXTERNAL TABLE.");
	if (!storage.settings) fail("SETTINGS is required in CREATE EXTERNAL TABLE.");
	if (storage.engine) fail("ENGINE is not allowed in CREATE EXTERNAL TABLE.");
	node.storage = { ...storage, engine: call("ExternalTable") };
	const comment = parseComment(parser);
	if (comment !== undefined) node.comment = comment;
	return node;
});

const TABLE_OVERRIDE = keyword("TABLE OVERRIDE");
const COLUMNS = keyword("COLUMNS");

const tableOverride = (withName: boolean): Rule<TableOverride> =>
	rule("table override declaration", (parser) => {
		const storage: StorageDefinition = { kind: "storage" };
		const node: TableOverride = { kind: "table_override", storage };
		if (withName) {
			const name = parser.keyword(TABLE_OVERRIDE) ? nameRule(parser) : undefined;
			if (name === undefined || !parser.token(Token.OpeningRoundBracket)) return undefined;
			node.name = name;
		}
		const columns = (): boolean => {
			const found = parseColumnsInBrackets(parser);
			if (found) node.columns = found;
			return Boolean(found);
		};
		if (!parseKeys(parser, storage, [[COLUMNS, columns]])) return undefined;
		return withName && !parser.token(Token.ClosingRoundBracket) ? undefined : node;
	});

/** The definition behind `EXPLAIN TABLE OVERRIDE function(…)`. */
export const tableOverrideRule = tableOverride(false);
const namedTableOverrideRule = tableOverride(true);

const tableOverridesRule: Rule<TableOverride[]> = rule("table overrides declaration list", (parser) => {
	const byName = new Map<string, TableOverride>();
	const all = parseMany(parser, namedTableOverrideRule, (parser) => parser.token(Token.Comma)) ?? [];
	for (const override of all) byName.set(override.name!, override);
	return [...byName.values()];
});

const DATABASE = keyword("DATABASE");
const UUID = keyword("UUID");

const createDatabaseRule: Rule<CreateQuery> = rule("CREATE DATABASE query", (parser) => {
	const node = parseStart(parser);
	if (!node || !parser.keyword(DATABASE, false)) return undefined;
	node.object = "database";
	if (parser.keyword(IF_NOT_EXISTS)) node.ifNotExists = true;
	const name = nameOrParameterRule(parser);
	if (!name) return undefined;
	const { table: database, parameters } = toTarget(name);
	node.database = database;
	if (parameters) node.parameters = { database: parameters.table! };
	if (parser.keyword(UUID)) {
		const uuid = parseUuidText(parser);
		if (uuid === undefined) return undefined;
		node.uuid = uuid;
	}
	const storage = databaseStorageRule(parser);
	if (storage) node.storage = storage;
	const comment = parseComment(parser);
	if (comment !== undefined) node.comment = comment;
	const overrides = tableOverridesRule(parser)!;
	if (overrides.length > 0) node.overrides = overrides;
	return node;
});

const targetWords = {
	TO: { inner: keyword("TO INNER UUID"), name: keyword("TO") },
	INTO: { inner: keyword("INTO INNER UUID"), name: keyword("INTO") },
};

/** Reads where a view writes to: `INTO name` or `INTO INNER UUID '…'`. */
function parseViewTarget(parser: Parser, node: CreateQuery, word: "TO" | "INTO", targetRule: Rule<Identifier>): boolean {
	if (parser.keyword(targetWords[word].inner)) {
		const uuid = parseUuidText(parser);
		if (uuid !== undefined) node.toInnerUuid = uuid;
		return uuid !== undefined;
	}
	if (!parser.keyword(targetWords[word].name)) return true;
	const name = targetRule(parser);
	if (name) node.to = toTableName(name);
	return name !== undefined;
}

/** Reads `(columns) AS SELECT …`. */
function parseViewBody(parser: Parser, node: CreateQuery): boolean {
	const columns = parseColumnsInBrackets(parser);
	if (columns === undefined) return false;
	if (columns) node.columns = columns;
	const select = parser.keyword(AS) ? selectUnionRule(parser) : undefined;
	if (select) node.select = select;
	return select !== undefined;
}

const VIEW = keyword("VIEW");

const createViewRule: Rule<CreateQuery> = rule("CREATE VIEW query", (parser) => {
	const node = parseStart(parser);
	if (!node) return undefined;
	node.object = "view";
	if (parser.keyword(OR_REPLACE, false)) node.orReplace = true;
	if (!parser.keyword(VIEW)) return undefined;
	if (!node.orReplace && parser.keyword(IF_NOT_EXISTS)) node.ifNotExists = true;
	const name = tableNameRule(parser);
	if (!name) return undefined;
	Object.assign(node, toTarget(name));
	if (!parseViewTarget(parser, node, "TO", tableNameRule) || !parseViewBody(parser, node)) return undefined;
	const comment = parseComment(parser);
	if (comment !== undefined) node.comment = comment;
	return node;
});

const DICTIONARY = keyword("DICTIONARY");

const createDictionaryRule: Rule<CreateQuery> = rule("CREATE DICTIONARY", (parser) => {
	const node = parseStart(parser);
	if (!node || !parser.keyword(DICTIONARY, false)) return undefined;
	node.object = "dictionary";
	if (parser.keyword(IF_NOT_EXISTS)) node.ifNotExists = true;
	const name = tableNameRule(parser);
	if (!name) return undefined;
	Object.assign(node, toTarget(name));
	if (!node.attach) {
		const attributes = parser.token(Token.OpeningRoundBracket) ? attributesRule(parser) : undefined;
		const dictionary = attributes && parser.token(Token.ClosingRoundBracket) ? dictionaryRule(parser) : undefined;
		if (!dictionary) return undefined;
		Object.assign(node, { attributes, dictionary });
	}
	const comment = parseComment(parser);
	if (comment !== undefined) node.comment = comment;
	return node;
});

const SCHEDULED = keyword("SCHEDULED");
const MATERIALIZED_VIEW = keyword("MATERIALIZED VIEW");
const STORAGE_SETTINGS = keyword("STORAGE_SETTINGS");
const TTL = keyword("TTL");

const createMaterializedViewRule: Rule<CreateQuery> = rule("CREATE MATERIALIZED VIEW query", (parser) => {
	const node = parseStart(parser);
	if (!node) return undefined;
	node.object = parser.keyword(SCHEDULED) ? "scheduled_materialized_view" : "materialized_view";
	if (!parser.keyword(MATERIALIZED_VIEW)) return undefined;
	if (parser.keyword(IF_NOT_EXISTS)) node.ifNotExists = true;
	const name = plainTableNameRule(parser);
	if (!name) return undefined;
	Object.assign(node, toTarget(name));
	if (!parseViewTarget(parser, node, "INTO", plainTableNameRule)) return undefined;
	if (node.object === "scheduled_materialized_view" && !node.to) {
		const reason = "Scheduled Materialized View requires an explicit target stream or table via `INTO target_stream";
		throw new DbError("UNSUPPORTED", reason);
	}
	if (!parseViewBody(parser, node)) return undefined;
	if (parser.keyword(STORAGE_SETTINGS)) {
		const settings = settingsListRule(parser);
		if (!settings) return undefined;
		node.storageSettings = settings.changes;
	}
	if (parser.keyword(TTL)) {
		const ttl = ttlListRule(parser);
		if (!ttl) return undefined;
		node.innerTtl = ttl;
	}
	const comment = parseComment(parser);
	if (comment !== undefined) node.comment = comment;
	return node;
});

export const createRule = firstOf<CreateQuery>(() => [
	createStreamRule,
	createExternalTableRule,
	createDatabaseRule,
	createViewRule,
	createDictionaryRule,
	createMaterializedViewRule,
]);
