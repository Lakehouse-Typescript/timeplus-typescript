import { DbError } from "../common/errors.ts";
import type {
	AlterNamedCollectionQuery,
	CreateAlertQuery,
	CreateDiskQuery,
	CreateFormatSchemaQuery,
	CreateFunctionQuery,
	CreateNamedCollectionQuery,
	CreateStoragePolicyQuery,
	CreateTaskQuery,
	DropObjectQuery,
	Expression,
	FunctionArgument,
	Interval,
	IntervalUnit,
	KeyValuePair,
	Literal,
	SettingChange,
} from "./ast.ts";
import { typeRule } from "./data-type.ts";
import { pairRule } from "./dictionaries.ts";
import { formatOneLine } from "./format.ts";
import { nameRule, plainTableNameRule, toTarget } from "./identifiers.ts";
import { Token } from "./lexer.ts";
import { numberRule, stringRule } from "./literals.ts";
import { type Keyword, keyword, list, namedKeyword, noSeparator, type Parser, parseMany, type Rule, rule } from "./parser.ts";
import { selectRule } from "./select.ts";
import { parseSettingChange, settingsListRule } from "./settings.ts";
import { callRule, intervalRule, lambdaRule } from "./simple-expressions.ts";
import { badGet } from "./syntax-error.ts";

/** Functions, alerts, tasks, disks, policies, format schemas and named collections. */

const CREATE = keyword("CREATE");
const OR_REPLACE = keyword("OR REPLACE");
const IF_NOT_EXISTS = keyword("IF NOT EXISTS");
const IF_EXISTS = keyword("IF EXISTS");
const AS = keyword("AS");
const SETTINGS = keyword("SETTINGS");
const TYPE = keyword("TYPE");

/** Reads a name that can also be written as a string. */
export function parseNameOrString(parser: Parser, hint = true): string | undefined {
	return nameRule(parser, hint) ?? stringRule(parser);
}

interface Named {
	name: string;
	database?: string;
	orReplace?: boolean;
	ifNotExists?: boolean;
}

interface StartOptions {
	parseName?: (parser: Parser) => string | undefined;
	/** The name can have a database in front. */
	withDatabase?: boolean;
	/** Messages do not mention `OR REPLACE`. */
	quietReplace?: boolean;
}

/** Reads `name` or `database.name`. */
function parseQualifiedName(parser: Parser): Pick<Named, "name" | "database"> | undefined {
	const first = nameRule(parser);
	if (first === undefined) return undefined;
	if (!parser.token(Token.Dot)) return { name: first };
	const second = nameRule(parser);
	return second === undefined ? undefined : { database: first, name: second };
}

/** Reads `CREATE OR REPLACE WORD IF NOT EXISTS name`. */
function parseStart(parser: Parser, isKind: () => boolean, options: StartOptions = {}): Named | undefined {
	const { parseName = nameRule, withDatabase = false, quietReplace = false } = options;
	if (!parser.keyword(CREATE)) return undefined;
	const orReplace = parser.keyword(OR_REPLACE, !quietReplace);
	if (!isKind()) return undefined;
	const ifNotExists = !orReplace && parser.keyword(IF_NOT_EXISTS);
	const flags = { ...(orReplace && { orReplace }), ...(ifNotExists && { ifNotExists }) };
	if (withDatabase) {
		const name = parseQualifiedName(parser);
		return name && { ...name, ...flags };
	}
	const name = parseName(parser);
	return name === undefined ? undefined : { name, ...flags };
}

const FUNCTION = keyword("FUNCTION");
const AGGREGATE_FUNCTION = keyword("AGGREGATE FUNCTION");
const REMOTE_FUNCTION = keyword("REMOTE FUNCTION");
const RETURNS = keyword("RETURNS");
const LANGUAGE_JAVASCRIPT = keyword("LANGUAGE JAVASCRIPT");
const LANGUAGE_PYTHON = keyword("LANGUAGE PYTHON");

const argumentRule: Rule<FunctionArgument> = rule("Function Argument query", (parser) => {
	const name = parser.isValid() ? nameRule(parser) : undefined;
	const type = name === undefined ? undefined : typeRule(parser);
	return type && { name: name!, type };
});
const argumentList = list(argumentRule, undefined, false);

const argumentsRule: Rule<FunctionArgument[]> = rule("Arguments query", (parser) => {
	if (parser.type !== Token.OpeningRoundBracket) return undefined;
	parser.pos++;
	const found = argumentList(parser);
	if (!found || parser.type !== Token.ClosingRoundBracket) return undefined;
	parser.pos++;
	return found;
});

/** Properties of remote functions and the types their values need. */
const remoteProperties: Readonly<Record<string, "string" | "uint64">> = {
	url: "string",
	auth_method: "string",
	auth_header: "string",
	auth_key: "string",
	execution_timeout: "uint64",
};
const fieldTypes = { string: "String", uint64: "UInt64" } as const;

const distinctPairsRule: Rule<KeyValuePair[]> = rule("set of pairs", (parser) => {
	const seen = new Set<string>();
	return parseMany(
		parser,
		(parser) => {
			const pair = pairRule(parser);
			if (!pair) return undefined;
			if (seen.has(pair.key)) throw new DbError("DUPLICATE_KEY", `Duplicate key '${pair.key}' has existed previously`);
			seen.add(pair.key);
			return pair;
		},
		noSeparator,
	);
});

function checkRemoteProperties(pairs: readonly KeyValuePair[]): void {
	const values = new Map<string, string | bigint>();
	for (const { key, value } of pairs) {
		if (Array.isArray(value) || value.kind !== "literal") {
			throw new DbError("SYNTAX_ERROR", `Value for '${key}' must be a literal`);
		}
		const needed = Object.hasOwn(remoteProperties, key) ? remoteProperties[key] : undefined;
		if (!needed) throw new DbError("SYNTAX_ERROR", `Unknown remote function parameter '${key}'`);
		const constant = value.value;
		if (constant.type !== needed) {
			throw badGet(constant, fieldTypes[needed]);
		}
		values.set(key, constant.value as string | bigint);
		if (key === "auth_method" && constant.value !== "none" && constant.value !== "auth_header") {
			throw new DbError("UNKNOWN_FUNCTION", "Unknown auth method");
		}
	}
	if (!values.has("url")) throw new DbError("UNKNOWN_FUNCTION", "URL is required for remote function");
	const hasHeader = values.has("auth_header");
	const hasKey = values.has("auth_key");
	if (values.get("auth_method") === "auth_header") {
		if (hasHeader && hasKey) return;
		throw new DbError("UNKNOWN_FUNCTION", "Auth header and auth key are required for auth_header auth method");
	}
	if (hasHeader || hasKey) throw new DbError("BAD_ARGUMENTS", "Auth method is 'none', but auth header or auth key is set.");
}

/** Reads `RETURNS type LANGUAGE … AS $$ … $$ SETTINGS …`. */
function parseUserCode(parser: Parser, node: CreateFunctionQuery, isRemote: boolean): boolean {
	const returnType = typeRule(parser);
	if (!returnType) return false;
	node.returnType = returnType;
	if (parser.keyword(LANGUAGE_JAVASCRIPT)) node.language = "javascript";
	else if (parser.keyword(LANGUAGE_PYTHON)) node.language = "python";
	if (!isRemote && !parser.keyword(AS)) return false;
	if (node.language === "javascript" || node.language === "python") {
		const source = stringRule(parser);
		if (source === undefined) return false;
		node.source = source;
	}
	if (parser.keyword(SETTINGS)) {
		const settings = settingsListRule(parser);
		if (!settings) return false;
		const parameters = (settings.parameters ?? []).map(({ name, value }) => ({
			name: `param_${name}`,
			value: { type: "string" as const, value },
		}));
		node.settings = [...settings.changes, ...parameters];
	}
	return true;
}

export const createFunctionRule: Rule<CreateFunctionQuery> = rule("CREATE FUNCTION query", (parser) => {
	let aggregate = false;
	let isRemote = false;
	const isKind = () => {
		if (parser.keyword(FUNCTION)) return true;
		aggregate = parser.keyword(AGGREGATE_FUNCTION);
		isRemote = !aggregate && parser.keyword(REMOTE_FUNCTION);
		return aggregate || isRemote;
	};
	const start = parseStart(parser, isKind, { quietReplace: true });
	if (!start) return undefined;
	const node: CreateFunctionQuery = { kind: "create_function", ...start, language: "sql" };
	if (aggregate) node.aggregate = true;
	const args = argumentsRule(parser);
	if (args) node.arguments = args;
	if (args && parser.keyword(RETURNS)) {
		if (!parseUserCode(parser, node, isRemote)) return undefined;
	} else {
		const body = parser.keyword(AS) ? lambdaRule(parser) : undefined;
		if (!body) return undefined;
		node.body = body;
	}
	if (isRemote) {
		const remote = distinctPairsRule(parser);
		if (!remote) return undefined;
		checkRemoteProperties(remote);
		node.remote = remote;
		if (node.language === "sql") node.language = "remote";
	}
	return node;
});

// Alerts and tasks

/** Units that intervals of alerts and tasks can have, and those that are too long. */
const intervalUnits = new Set(["nanosecond", "microsecond", "millisecond", "second", "minute", "hour", "day"]);
const longUnits = new Set(["week", "month", "quarter", "year"]);

/** The interval that a call such as `to_interval_second(5)` stands for. */
function toInterval(node: Expression): Interval {
	const unit = node.kind === "function" ? /^to_interval_(\w+)$/.exec(node.name)?.[1] : undefined;
	if (unit !== undefined && longUnits.has(unit)) {
		throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", "Invalid interval: the max interval kind supported is DAY.");
	}
	if (node.kind !== "function" || unit === undefined || !intervalUnits.has(unit)) {
		throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", "Invalid interval");
	}
	const argument = node.args[0]?.kind === "literal" ? node.args[0].value : undefined;
	let value: number;
	if (argument?.type === "uint64" || argument?.type === "int64") value = Number(BigInt.asIntN(64, argument.value));
	else if (argument?.type === "string" && /^\s*[-+]?\d/.test(argument.value)) value = Number.parseInt(argument.value, 10);
	else throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", "Invalid interval argument");
	if (value <= 0) throw new DbError("BAD_ARGUMENTS", `Invalid interval value '${formatOneLine(node)}', it must be a positive integer`);
	return { value, unit: unit as IntervalUnit };
}

/** Reads a constant interval; `reason` is added to errors about its value. */
function parseInterval(parser: Parser, reason: string, hint: boolean): Interval | undefined {
	const node = callRule(parser, hint) ?? intervalRule(parser, hint);
	if (!node) return undefined;
	try {
		return toInterval(node);
	} catch (error) {
		throw error instanceof DbError ? error.addMessage(reason) : error;
	}
}

/** Reads how many events or alerts there can be. */
function parseCount(parser: Parser, what: string, hint: boolean): bigint | undefined {
	const node: Literal | undefined = numberRule(parser, hint);
	if (!node) return undefined;
	const { value } = node.value as { value: number | bigint };
	if (typeof value === "number") {
		if (!Number.isFinite(value)) throw new DbError("CANNOT_CONVERT_TYPE", "Cannot convert infinite value to integer type");
		if (value > 2 ** 64 || value < 0) {
			throw new DbError("CANNOT_CONVERT_TYPE", "Cannot convert out of range floating point value to integer type");
		}
	}
	const count = BigInt.asUintN(64, BigInt(typeof value === "number" ? Math.trunc(value) : value));
	if (count === 0n) throw new DbError("BAD_ARGUMENTS", `${what} size cannot be zero`);
	return count;
}

const ALERT = keyword("ALERT");
const ALERTS = keyword("ALERTS");
const BATCH = keyword("BATCH");
const EVENT = keyword("EVENT");
const EVENTS = keyword("EVENTS");
const WITH_TIMEOUT = keyword("WITH TIMEOUT");
const LIMIT = keyword("LIMIT");
const PER = keyword("PER");
const CALL = keyword("CALL");

export const createAlertRule: Rule<CreateAlertQuery> = rule("CREATE ALERT query", (parser, hint) => {
	const start = parseStart(parser, () => parser.keyword(ALERT), { quietReplace: true, withDatabase: true });
	if (!start) return undefined;
	const parts: Pick<CreateAlertQuery, "batch" | "limit"> = {};
	if (parser.keyword(BATCH)) {
		const size = parseCount(parser, "Batch", hint);
		if (size === undefined || (!parser.keyword(EVENT) && !parser.keyword(EVENTS)) || !parser.keyword(WITH_TIMEOUT)) return undefined;
		const timeout = parseInterval(parser, "Invalid batch timeout", hint);
		if (!timeout) return undefined;
		parts.batch = { size, timeout };
	}
	if (parser.keyword(LIMIT)) {
		const count = parseCount(parser, "Limit", hint);
		if (count === undefined || (!parser.keyword(ALERT) && !parser.keyword(ALERTS)) || !parser.keyword(PER)) return undefined;
		const interval = parseInterval(parser, "Invalid limit interval", hint);
		if (!interval) return undefined;
		parts.limit = { count, interval };
	}
	const functionName = parser.keyword(CALL) ? nameRule(parser) : undefined;
	const select = functionName !== undefined && parser.keyword(AS) ? selectRule(parser) : undefined;
	return select && { kind: "create_alert", ...start, ...parts, functionName: functionName!, select };
});

const TASK = keyword("TASK");
const SCHEDULE = keyword("SCHEDULE");
const TIMEOUT = keyword("TIMEOUT");
const CHECKPOINT = keyword("CHECKPOINT");
const INTO = keyword("INTO");

/** Reads the state of a task: a JSON object. */
function parseCheckpoint(parser: Parser): Pick<CreateTaskQuery, "checkpoint" | "checkpointNames"> | undefined {
	const text = stringRule(parser);
	if (text === undefined) return undefined;
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch {}
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		throw new DbError("BAD_ARGUMENTS", `CHECKPOINT should be in JSON format: actual=${text}`);
	}
	const names = Object.keys(value).sort();
	return names.length > 0 ? { checkpoint: text, checkpointNames: names } : {};
}

export const createTaskRule: Rule<CreateTaskQuery> = rule("CREATE TASK query", (parser, hint) => {
	const start = parseStart(parser, () => parser.keyword(TASK), { quietReplace: true, withDatabase: true });
	if (!start || !parser.keyword(SCHEDULE)) return undefined;
	const isCron = stringRule(parser) !== undefined;
	const schedule = isCron ? undefined : parseInterval(parser, "Invalid SCHEDULE interval", hint);
	if (!isCron && !schedule) return undefined;
	const timeout = parser.keyword(TIMEOUT) ? parseInterval(parser, "Invalid TIMEOUT", hint) : ({ value: 1, unit: "hour" } as const);
	const checkpoint = timeout && parser.keyword(CHECKPOINT) ? parseCheckpoint(parser) : {};
	if (!timeout || !checkpoint) return undefined;
	const into = parser.keyword(INTO) ? plainTableNameRule(parser) : null;
	if (into === undefined || !parser.keyword(AS)) return undefined;
	// The query is only parsed when the task runs.
	const { begin } = parser;
	while (parser.isValid() && parser.type !== Token.Semicolon) parser.pos++;
	const sql = parser.sql.slice(begin, parser.begin);
	if (sql === "") throw new DbError("SYNTAX_ERROR", "Task execution <sql> is missing");
	if (!schedule) throw new DbError("NOT_IMPLEMENTED", "Task cron schedule is not implemented.");
	return { kind: "create_task", ...start, schedule, timeout, ...checkpoint, ...(into && { into: toTarget(into) }), sql };
});

// Disks, policies and format schemas

const DISK = keyword("DISK");
const STORAGE_POLICY = keyword("STORAGE POLICY");
const FORMAT_SCHEMA = keyword("FORMAT SCHEMA");

export const createDiskRule: Rule<CreateDiskQuery> = rule("CREATE DISK query", (parser) => {
	const start = parseStart(parser, () => parser.keyword(DISK));
	const definition = start && callRule(parser);
	return definition?.name === "disk" ? { kind: "create_disk", ...start!, definition } : undefined;
});

export const createStoragePolicyRule: Rule<CreateStoragePolicyQuery> = rule("CREATE STORAGE POLICY query", (parser) => {
	const start = parseStart(parser, () => parser.keyword(STORAGE_POLICY), { parseName: parseNameOrString });
	const config = start && parser.keyword(AS) ? stringRule(parser) : undefined;
	return config === undefined ? undefined : { kind: "create_storage_policy", ...start!, config };
});

export const createFormatSchemaRule: Rule<CreateFormatSchemaQuery> = rule("CREATE FORMAT SCHEMA query", (parser) => {
	const start = parseStart(parser, () => parser.keyword(FORMAT_SCHEMA), { quietReplace: true });
	const body = start && parser.keyword(AS) ? stringRule(parser) : undefined;
	const type = body !== undefined && parser.keyword(TYPE) ? parseNameOrString(parser) : undefined;
	return type === undefined ? undefined : { kind: "create_format_schema", ...start!, body: body!, type };
});

// Named collections

const CREATE_COLLECTION = namedKeyword("CREATE");
const ALTER_COLLECTION = namedKeyword("ALTER");
const NAMED_COLLECTION_NAME = namedKeyword("NAMED COLLECTION");
const NOT_OVERRIDABLE = namedKeyword("NOT OVERRIDABLE");
const OVERRIDABLE = namedKeyword("OVERRIDABLE");
const DELETE = namedKeyword("DELETE");
const SET = namedKeyword("SET");
const AS_COLLECTION = namedKeyword("AS");
const COLLECTION_IF_EXISTS = namedKeyword("IF EXISTS");
const COLLECTION_IF_NOT_EXISTS = namedKeyword("IF NOT EXISTS");

/** Reads `name = value [NOT] OVERRIDABLE, …`. */
function parseEntries(parser: Parser): Pick<CreateNamedCollectionQuery, "changes" | "overridable"> | undefined {
	const changes: SettingChange[] = [];
	const overridable = new Map<string, boolean>();
	do {
		const change = parseSettingChange(parser);
		if (!change) return undefined;
		changes.push(change);
		const canOverride = parser.keyword(NOT_OVERRIDABLE) ? false : parser.keyword(OVERRIDABLE) ? true : undefined;
		if (canOverride !== undefined && !overridable.has(change.name)) overridable.set(change.name, canOverride);
	} while (parser.silently(() => parser.token(Token.Comma)));
	return { changes, ...(overridable.size > 0 && { overridable: Object.fromEntries(overridable) }) };
}

export const createNamedCollectionRule: Rule<CreateNamedCollectionQuery> = rule("CREATE NAMED COLLECTION", (parser) => {
	if (!parser.keyword(CREATE_COLLECTION) || !parser.keyword(NAMED_COLLECTION_NAME)) return undefined;
	const ifNotExists = parser.keyword(COLLECTION_IF_NOT_EXISTS);
	const name = nameRule(parser);
	const entries = name !== undefined && parser.keyword(AS_COLLECTION) ? parseEntries(parser) : undefined;
	return entries && { kind: "create_named_collection", name: name!, ...(ifNotExists && { ifNotExists }), ...entries };
});

export const alterNamedCollectionRule: Rule<AlterNamedCollectionQuery> = rule("Alter NAMED COLLECTION query", (parser) => {
	if (!parser.keyword(ALTER_COLLECTION) || !parser.keyword(NAMED_COLLECTION_NAME)) return undefined;
	const ifExists = parser.keyword(COLLECTION_IF_EXISTS);
	const name = nameRule(parser);
	const entries = name === undefined ? undefined : parser.keyword(SET) ? parseEntries(parser) : { changes: [] };
	if (!entries) return undefined;
	const deleteKeys: string[] = [];
	if (parser.keyword(DELETE)) {
		do {
			const key = nameRule(parser);
			if (key === undefined) return undefined;
			deleteKeys.push(key);
		} while (parser.silently(() => parser.token(Token.Comma)));
	}
	return { kind: "alter_named_collection", name: name!, ...(ifExists && { ifExists }), ...entries, deleteKeys };
});

// DROP

const DROP = keyword("DROP");

interface DropOptions {
	title: string;
	word: Keyword;
	parseName?: (parser: Parser) => Pick<DropObjectQuery, "name" | "database"> | undefined;
	parseRest?: (parser: Parser) => Partial<DropObjectQuery> | undefined;
}

const parsePlainName = (parser: Parser) => {
	const name = nameRule(parser);
	return name === undefined ? undefined : { name };
};

function dropRule(object: DropObjectQuery["object"], options: DropOptions): Rule<DropObjectQuery> {
	const { title, word, parseName = parsePlainName, parseRest = () => ({}) } = options;
	return rule(title, (parser) => {
		if (!parser.keyword(DROP) || !parser.keyword(word)) return undefined;
		const ifExists = parser.keyword(IF_EXISTS);
		const name = parseName(parser);
		const rest = name && parseRest(parser);
		return rest && { kind: "drop_object", object, ...name!, ...(ifExists && { ifExists }), ...rest };
	});
}

export const dropAlertRule = dropRule("alert", { title: "DROP ALERT query", word: ALERT, parseName: parseQualifiedName });
export const dropTaskRule = dropRule("task", { title: "DROP TASK query", word: TASK, parseName: parseQualifiedName });
export const dropDiskRule = dropRule("disk", { title: "DROP Disk query", word: DISK });
export const dropStoragePolicyRule = dropRule("storage_policy", {
	title: "DROP Disk query",
	word: STORAGE_POLICY,
	parseName: (parser) => {
		const name = parseNameOrString(parser);
		return name === undefined ? undefined : { name };
	},
});
export const dropNamedCollectionRule = dropRule("named_collection", {
	title: "DROP NAMED COLLECTION query",
	word: keyword("NAMED COLLECTION"),
});
export const dropFormatSchemaRule = dropRule("format_schema", {
	title: "DROP FORMAT SCHEMA query",
	word: FORMAT_SCHEMA,
	parseRest: (parser) => {
		if (!parser.keyword(TYPE)) return {};
		const schemaType = parseNameOrString(parser);
		return schemaType === undefined ? undefined : { schemaType };
	},
});
export const dropFunctionRule = dropRule("function", {
	title: "DROP FUNCTION query",
	word: FUNCTION,
	parseRest: (parser) => {
		if (!parser.keyword(SETTINGS)) return {};
		const settings = settingsListRule(parser);
		return settings && { output: { settings: settings.changes } };
	},
});
