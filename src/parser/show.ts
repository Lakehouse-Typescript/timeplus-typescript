import type { DescribeCacheQuery, DescribeQuery, QueryParameter, ShowCreateObjectQuery, ShowCreateQuery, ShowQuery } from "./ast.ts";
import { looselyAliasedExpression, nameOrParameterRule, nameRule, parseTableTarget } from "./identifiers.ts";
import { literalRule, stringRule } from "./literals.ts";
import { firstOf, type Keyword, keyword, type Parser, type Rule, rule } from "./parser.ts";
import { parseNameOrString } from "./objects.ts";
import { badGet } from "./syntax-error.ts";
import { tableExpressionRule } from "./tables.ts";

/** `SHOW`, `DESCRIBE` and `EXISTS`. */

const SHOW = keyword("SHOW");
const CREATE = keyword("CREATE");
const NOT = keyword("NOT");
const LIKE = keyword("LIKE");
const ILIKE = keyword("ILIKE");
const WHERE = keyword("WHERE");
const LIMIT = keyword("LIMIT");
const FROM = keyword("FROM");
const IN = keyword("IN");
const TYPE = keyword("TYPE");

type What = ShowQuery["what"];

interface Filters {
	/** `NOT` can stand before `LIKE`. */
	not?: boolean;
	where?: boolean;
	/** `LIKE` is needed. */
	needed?: boolean;
	limit?: boolean;
}

/** Reads `NOT LIKE '…'`, `WHERE …` and `LIMIT …`. */
function parseFilters(parser: Parser, node: ShowQuery, { not = true, where = false, needed = false, limit = true }: Filters): boolean {
	if (not && parser.keyword(NOT)) node.notLike = true;
	const insensitive = parser.keyword(ILIKE);
	if (insensitive || parser.keyword(LIKE)) {
		if (insensitive) node.caseInsensitiveLike = true;
		const like = stringRule(parser);
		if (like === undefined) return false;
		node.like = like;
	} else if (node.notLike || needed) return false;
	else if (where && parser.keyword(WHERE)) {
		const condition = looselyAliasedExpression(parser);
		if (!condition) return false;
		node.where = condition;
	}
	if (limit && parser.keyword(LIMIT)) {
		const length = looselyAliasedExpression(parser);
		if (!length) return false;
		node.limit = length;
	}
	return true;
}

const DATABASES = keyword("DATABASES");
const FILESYSTEM_CACHES = keyword("FILESYSTEM CACHES");
const CLUSTERS = keyword("CLUSTERS");
const CLUSTER = keyword("CLUSTER");
const CHANGED = keyword("CHANGED");
const SETTINGS = keyword("SETTINGS");
const TEMPORARY = keyword("TEMPORARY");
const INPUTS = keyword("INPUTS");
const TABLES = keyword("TABLES");
const STREAMS = keyword("STREAMS");
const VIEWS = keyword("VIEWS");
const DICTIONARIES = keyword("DICTIONARIES");

/** Reads `STREAMS`, `VIEWS` and the like. */
function parseTableKind(parser: Parser): What | undefined {
	if (parser.keyword(INPUTS)) return "inputs";
	if (parser.keyword(TABLES) || parser.keyword(STREAMS)) return "streams";
	if (parser.keyword(VIEWS)) return "views";
	return parser.keyword(DICTIONARIES, false) ? "dictionaries" : undefined;
}

export const showStreamsRule: Rule<ShowQuery> = rule(
	"SHOW [TEMPORARY] TABLES|DATABASES|CLUSTERS|CLUSTER 'name' [[NOT] [I]LIKE 'str'] [LIMIT expr]",
	(parser) => {
		if (!parser.keyword(SHOW)) return undefined;
		const show = (what: What): ShowQuery => ({ kind: "show", what });
		const filtered = (node: ShowQuery, filters: Filters) => (parseFilters(parser, node, filters) ? node : undefined);
		if (parser.keyword(DATABASES, false)) return filtered(show("databases"), {});
		if (parser.keyword(FILESYSTEM_CACHES)) return show("filesystem_caches");
		if (parser.keyword(CLUSTERS)) return filtered(show("clusters"), {});
		if (parser.keyword(CLUSTER)) {
			const cluster = parseNameOrString(parser);
			return cluster === undefined ? undefined : { ...show("cluster"), cluster };
		}
		const changed = parser.keyword(CHANGED);
		if (changed || parser.keyword(SETTINGS)) {
			if (changed && !parser.keyword(SETTINGS)) return undefined;
			return filtered({ ...show("settings"), ...(changed && { changed }) }, { not: false, needed: true, limit: false });
		}
		const temporary = parser.quietKeyword(TEMPORARY);
		const what = parseTableKind(parser);
		if (!what) return undefined;
		const node: ShowQuery = { ...show(what), ...(temporary && { temporary }) };
		if (parser.keyword(FROM) || parser.keyword(IN)) {
			const from = nameRule(parser);
			if (from === undefined) return undefined;
			node.from = from;
		}
		return filtered(node, { where: true });
	},
);

/** Rules for `SHOW WORD …`. */
function showRule(title: string, word: string, what: What, parseRest: (parser: Parser, node: ShowQuery) => boolean): Rule<ShowQuery> {
	const next = keyword(word);
	return rule(title, (parser) => {
		if (!parser.keyword(SHOW) || !parser.keyword(next)) return undefined;
		const node: ShowQuery = { kind: "show", what };
		return parseRest(parser, node) ? node : undefined;
	});
}

export const showDisksRule = showRule("SHOW DISKS [[NOT] [I]LIKE 'str'] [LIMIT expr]", "DISKS", "disks", (parser, node) =>
	parseFilters(parser, node, { where: true }),
);
export const showStoragePoliciesRule = showRule(
	"SHOW STORAGE POLICIES [[NOT] [I]LIKE 'str'] [LIMIT expr]",
	"STORAGE POLICIES",
	"storage_policies",
	(parser, node) => parseFilters(parser, node, { where: true }),
);
export const showFunctionsRule = showRule("SHOW FUNCTIONS query", "FUNCTIONS", "functions", (parser, node) => {
	if (!parser.keyword(WHERE)) return true;
	const where = looselyAliasedExpression(parser);
	if (where) node.where = where;
	return where !== undefined;
});
export const showFormatSchemasRule = showRule("SHOW FORMAT SCHEMAS query", "FORMAT SCHEMAS", "format_schemas", (parser, node) => {
	if (!parser.keyword(TYPE)) return true;
	const type = parseNameOrString(parser);
	if (type !== undefined) node.schemaType = type;
	return type !== undefined;
});

const ofDatabase =
	(...words: Keyword[]) =>
	(parser: Parser, node: ShowQuery): boolean => {
		if (!words.some((word) => parser.keyword(word))) return true;
		const from = nameRule(parser);
		if (from !== undefined) node.from = from;
		return from !== undefined;
	};
export const showAlertsRule = showRule("SHOW ALERTS query", "ALERTS", "alerts", ofDatabase(FROM));
export const showTasksRule = showRule("SHOW TASKS query", "TASKS", "tasks", ofDatabase(FROM, IN));

const plainShowRule = (title: string, words: string, what: What): Rule<ShowQuery> => {
	const all = keyword(words);
	return rule(title, (parser) => (parser.keyword(all) ? { kind: "show", what } : undefined));
};
export const showProcesslistRule = plainShowRule("SHOW PROCESSLIST query", "SHOW PROCESSLIST", "processlist");
export const showAccessRule = plainShowRule("SHOW ACCESS query", "SHOW ACCESS", "access");
export const showPrivilegesRule = plainShowRule("SHOW PRIVILEGES query", "SHOW PRIVILEGES", "privileges");

// SHOW CREATE

type ShownObject = ShowCreateObjectQuery["object"];

function showCreateRule(object: ShownObject, title: string, words: string[], options: { withDatabase?: boolean; withType?: boolean } = {}) {
	const kind = words.map(keyword);
	return rule<ShowCreateObjectQuery>(title, (parser) => {
		if (!parser.keyword(SHOW) || !parser.keyword(CREATE) || !kind.every((word) => parser.keyword(word))) return undefined;
		const node: ShowCreateObjectQuery = { kind: "show_create_object", object, name: "" };
		if (options.withDatabase) {
			const target = parseTableTarget(parser);
			if (!target) return undefined;
			node.name = target.table;
			if (target.database !== undefined) node.database = target.database;
			if (target.parameters) node.parameters = renameParameter(target.parameters);
		} else {
			const name = nameOrParameterRule(parser);
			if (!name) return undefined;
			node.name = name.parts[0]!;
			if (name.parameters) node.parameters = { name: name.parameters[0]! };
		}
		if (options.withType && parser.keyword(TYPE)) {
			const type = parseNameOrString(parser);
			if (type === undefined) return undefined;
			node.schemaType = type;
		}
		return node;
	});
}

const renameParameter = ({ database, table }: { database?: QueryParameter; table?: QueryParameter }) => ({
	...(database && { database }),
	...(table && { name: table }),
});

export const showCreateFunctionRule = showCreateRule("function", "SHOW CREATE FUNCTION query", ["FUNCTION"]);
export const showCreateDiskRule = showCreateRule("disk", "SHOW CREATE DISK query", ["DISK"]);
export const showCreateAlertRule = showCreateRule("alert", "SHOW CREATE ALERT query", ["ALERT"], { withDatabase: true });
export const showCreateTaskRule = showCreateRule("task", "SHOW CREATE TASK query", ["TASK"], { withDatabase: true });
export const showCreateFormatSchemaRule = showCreateRule("format_schema", "SHOW CREATE FORMAT SCHEMA query", ["FORMAT", "SCHEMA"], {
	withType: true,
});

const EXISTS = keyword("EXISTS");
const DATABASE = keyword("DATABASE");
const STREAM = keyword("STREAM");
const TABLE = keyword("TABLE");
const INPUT = keyword("INPUT");
const VIEW = keyword("VIEW");
const DICTIONARY = keyword("DICTIONARY");

/** `EXISTS STREAM name`, `SHOW CREATE STREAM name` and the same for other things. */
export const tablePropertiesRule: Rule<ShowCreateQuery> = rule("EXISTS or SHOW CREATE query", (parser) => {
	const kind = parser.keyword(EXISTS) ? "exists" : "show_create";
	if (kind === "show_create" && (!parser.keyword(SHOW) || !parser.keyword(CREATE))) return undefined;
	const node: ShowCreateQuery = { kind, object: "stream" };
	if (parser.keyword(DATABASE)) {
		const name = nameOrParameterRule(parser);
		if (!name) return undefined;
		const parameter = name.parameters?.[0];
		return { kind, object: "database", database: name.parts[0]!, ...(parameter && { parameters: { database: parameter } }) };
	}
	let temporary = false;
	if (kind === "exists") {
		if (parser.keyword(VIEW)) node.object = "view";
		else {
			temporary = parser.keyword(TEMPORARY);
			const isStream = [STREAM, TABLE, INPUT].some((word) => parser.peekKeyword(word));
			if (!isStream && parser.peekKeyword(DICTIONARY)) node.object = "dictionary";
		}
	} else if (parser.peekKeyword(DICTIONARY)) node.object = "dictionary";
	else if (parser.keyword(VIEW)) node.object = "view";
	if (node.object !== "view") {
		if (temporary || parser.keyword(TEMPORARY)) node.temporary = true;
		[STREAM, INPUT, TABLE, DICTIONARY].some((word) => parser.keyword(word));
	}
	const target = parseTableTarget(parser);
	return target && { ...node, ...target };
});

// DESCRIBE

const DESCRIBE = keyword("DESCRIBE");
const DESC = keyword("DESC");
const FILESYSTEM_CACHE = keyword("FILESYSTEM CACHE");

const describeCacheRule: Rule<DescribeCacheQuery> = rule("DESCRIBE FILESYSTEM CACHE query", (parser) => {
	if ((!parser.keyword(DESCRIBE) && !parser.keyword(DESC)) || !parser.keyword(FILESYSTEM_CACHE)) return undefined;
	const name = literalRule(parser)?.value;
	if (name && name.type !== "string") throw badGet(name, "String");
	return name && { kind: "describe_cache", name: name.value };
});

const describeTableRule: Rule<DescribeQuery> = rule("DESCRIBE query", (parser) => {
	if (!parser.keyword(DESCRIBE) && !parser.keyword(DESC)) return undefined;
	parser.keyword(STREAM);
	const table = tableExpressionRule(parser);
	return table && { kind: "describe", table };
});

export const describeRule = firstOf<DescribeCacheQuery | DescribeQuery>(() => [describeCacheRule, describeTableRule]);
