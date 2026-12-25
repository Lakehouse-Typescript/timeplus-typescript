import type {
	CheckQuery,
	DeleteQuery,
	DropQuery,
	KillQuery,
	OptimizeQuery,
	RenameQuery,
	SubscriptionQuery,
	TransactionQuery,
	UseQuery,
	WatchQuery,
} from "./ast.ts";
import { partitionRule } from "./alter.ts";
import { expressionRule } from "./expressions.ts";
import {
	deduplicateColumnRule,
	nameOrParameterRule,
	nameRule,
	parsePlainTableName,
	parseTableTarget,
	tableNameRule,
	toTarget,
} from "./identifiers.ts";
import { Token } from "./lexer.ts";
import { numberRule, stringLiteral, stringRule } from "./literals.ts";
import { keyword, list, type Parser, type Rule, rule } from "./parser.ts";
import { settingsListRule } from "./settings.ts";
import { callRule } from "./simple-expressions.ts";

/** Small statements that work on streams, queries and the session. */

const IF_EXISTS = keyword("IF EXISTS");
const PARTITION = keyword("PARTITION");
const WHERE = keyword("WHERE");
const SYNC = keyword("SYNC");
const FROM = keyword("FROM");
const SETTINGS = keyword("SETTINGS");

// DROP, DETACH, TRUNCATE

const DATABASE = keyword("DATABASE");
const VIEW = keyword("VIEW");
const DICTIONARY = keyword("DICTIONARY");
const INPUT = keyword("INPUT");
const TEMPORARY = keyword("TEMPORARY");
const STREAM = keyword("STREAM");
const PERMANENTLY = keyword("PERMANENTLY");
const NO_DELAY = keyword("NO DELAY");
const CASCADE = keyword("CASCADE");
const DROP = keyword("DROP");
const actions = [
	[DROP, "drop"],
	[keyword("DETACH"), "detach"],
	[keyword("TRUNCATE"), "truncate"],
] as const;

/** Reads what is dropped and its name. */
function parseDropped(parser: Parser, action: DropQuery["action"]): DropQuery | undefined {
	if (parser.keyword(DATABASE, false)) {
		const ifExists = parser.keyword(IF_EXISTS);
		const name = nameOrParameterRule(parser);
		if (!name) return undefined;
		const parameter = name.parameters?.[0];
		const parameters = parameter && { parameters: { database: parameter } };
		return { kind: "drop", action, object: "database", ...(ifExists && { ifExists }), database: name.parts[0]!, ...parameters };
	}
	let object: DropQuery["object"] = "stream";
	let temporary = false;
	if (parser.keyword(VIEW)) object = "view";
	else if (parser.keyword(DICTIONARY, false)) object = "dictionary";
	else if (parser.keyword(INPUT, false)) object = "input";
	else {
		temporary = parser.keyword(TEMPORARY, false);
		if (!parser.keyword(STREAM) && action !== "truncate") return undefined;
	}
	const ifExists = parser.keyword(IF_EXISTS);
	const target = parseTableTarget(parser);
	return target && { kind: "drop", action, object, ...(temporary && { temporary }), ...(ifExists && { ifExists }), ...target };
}

export const dropRule: Rule<DropQuery> = rule("DROP query", (parser) => {
	const action = actions.find(([word]) => parser.keyword(word))?.[1];
	const node = action && parseDropped(parser, action);
	if (!node) return undefined;
	if (action === "detach" && parser.keyword(PERMANENTLY)) node.permanently = true;
	if (parser.keyword(NO_DELAY) || parser.keyword(SYNC)) node.noDelay = true;
	if (parser.keyword(CASCADE)) node.cascade = true;
	return node;
});

const EXTERNAL_TABLE = keyword("EXTERNAL TABLE");

export const dropExternalTableRule: Rule<DropQuery> = rule("DROP EXTERNAL TABLE query", (parser) => {
	if (!parser.keyword(DROP) || !parser.keyword(EXTERNAL_TABLE)) return undefined;
	const ifExists = parser.keyword(IF_EXISTS);
	const name = tableNameRule(parser);
	if (!name) return undefined;
	const { uuid, ...target } = toTarget(name);
	return { kind: "drop", action: "drop", object: "external_table", ...(ifExists && { ifExists }), ...target };
});

// Other statements on streams

const RENAME_STREAM = keyword("RENAME STREAM");
const TO = keyword("TO");

export const renameRule: Rule<RenameQuery> = rule("RENAME query", (parser) => {
	if (!parser.keyword(RENAME_STREAM)) return undefined;
	const elements: RenameQuery["elements"] = [];
	do {
		const ifExists = parser.keyword(IF_EXISTS);
		const from = parsePlainTableName(parser, false);
		const to = from && parser.quietKeyword(TO) ? parsePlainTableName(parser, false) : undefined;
		if (!to) return undefined;
		elements.push({ from: from!, to, ...(ifExists && { ifExists }) });
	} while (parser.silently(() => parser.token(Token.Comma)));
	return { kind: "rename", object: "stream", elements };
});

const OPTIMIZE_STREAM = keyword("OPTIMIZE STREAM");
const FINAL = keyword("FINAL");
const DEDUPLICATE = keyword("DEDUPLICATE");
const BY = keyword("BY");
const deduplicateColumns = list(deduplicateColumnRule, undefined, false);

export const optimizeRule: Rule<OptimizeQuery> = rule("OPTIMIZE query", (parser) => {
	const target = parser.keyword(OPTIMIZE_STREAM) ? parseTableTarget(parser) : undefined;
	if (!target) return undefined;
	const node: OptimizeQuery = { kind: "optimize", ...target };
	if (parser.keyword(PARTITION)) {
		const partition = partitionRule(parser);
		if (!partition) return undefined;
		node.partition = partition;
	}
	if (parser.keyword(FINAL)) node.final = true;
	if (parser.keyword(DEDUPLICATE)) node.deduplicate = true;
	if (node.deduplicate && parser.keyword(BY)) {
		const columns = deduplicateColumns(parser);
		if (!columns) return undefined;
		node.deduplicateBy = columns;
	}
	return node;
});

const CHECK_TABLE = keyword("CHECK TABLE");

export const checkRule: Rule<CheckQuery> = rule("ALTER query", (parser) => {
	const target = parser.keyword(CHECK_TABLE) ? parseTableTarget(parser, true) : undefined;
	if (!target) return undefined;
	if (!parser.keyword(PARTITION)) return { kind: "check", ...target };
	const partition = partitionRule(parser);
	return partition && { kind: "check", ...target, partition };
});

const DELETE = keyword("DELETE");

export const deleteRule: Rule<DeleteQuery> = rule("Delete query", (parser) => {
	const target = parser.keyword(DELETE) && parser.keyword(FROM) ? parseTableTarget(parser, true) : undefined;
	const where = target && parser.keyword(WHERE) ? expressionRule(parser) : undefined;
	if (!where) return undefined;
	const node: DeleteQuery = { kind: "delete", ...target!, where };
	if (!parser.keyword(SETTINGS)) return node;
	const settings = settingsListRule(parser);
	return settings && { ...node, output: { settings: settings.changes } };
});

const WATCH = keyword("WATCH");
const EVENTS = keyword("EVENTS");
const LIMIT = keyword("LIMIT");

export const watchRule: Rule<WatchQuery> = rule("WATCH query", (parser) => {
	const target = parser.keyword(WATCH) ? parseTableTarget(parser) : undefined;
	if (!target) return undefined;
	const node: WatchQuery = { kind: "watch", ...target };
	if (parser.keyword(EVENTS)) node.events = true;
	if (parser.keyword(LIMIT)) {
		const limit = numberRule(parser);
		if (!limit) return undefined;
		node.limit = limit;
	}
	return node;
});

// Queries that run, transactions, the session

const KILL = keyword("KILL");
const ASYNC = keyword("ASYNC");
const TEST = keyword("TEST");
const killed = [
	[keyword("QUERY"), "query"],
	[keyword("MUTATION"), "mutation"],
	[keyword("PART_MOVE_TO_SHARD"), "part_move_to_shard"],
	[keyword("TRANSACTION"), "transaction"],
] as const;

export const killRule: Rule<KillQuery> = rule("KILL QUERY query", (parser) => {
	const object = parser.keyword(KILL) ? killed.find(([word]) => parser.keyword(word))?.[1] : undefined;
	const where = object && parser.keyword(WHERE) ? expressionRule(parser) : undefined;
	if (!where) return undefined;
	const node: KillQuery = { kind: "kill", object: object!, where };
	if (parser.keyword(SYNC)) node.sync = true;
	else if (!parser.keyword(ASYNC) && parser.keyword(TEST)) node.test = true;
	return node;
});

const UNSUBSCRIBE = keyword("UNSUBSCRIBE");
const UNSUBSCRIBE_TO = keyword("TO");
const RECOVER = keyword("RECOVER");

const subscription = (kind: SubscriptionQuery["kind"], title: string, word: typeof RECOVER, second: typeof RECOVER) =>
	rule<SubscriptionQuery>(title, (parser) => {
		const id = parser.keyword(word) && parser.keyword(second) ? stringRule(parser) : undefined;
		return id === undefined ? undefined : { kind, id: stringLiteral(id) };
	});

export const unsubscribeRule = subscription(
	"unsubscribe",
	"UNSUBSCRIBE FROM SELECT query, possibly with UNION SETTINGS query_id=uuid",
	UNSUBSCRIBE,
	UNSUBSCRIBE_TO,
);
export const recoverRule = subscription("recover", "RECOVER FROM SELECT query, possibly with UNION SETTINGS query_id=uuid", RECOVER, FROM);

const SET_SNAPSHOT = keyword("SET TRANSACTION SNAPSHOT");
const transactionActions = [
	[keyword("BEGIN TRANSACTION"), "begin"],
	[keyword("COMMIT"), "commit"],
	[keyword("ROLLBACK"), "rollback"],
] as const;

export const transactionRule: Rule<TransactionQuery> = rule("TCL query", (parser) => {
	const action = transactionActions.find(([word]) => parser.keyword(word))?.[1];
	if (action) return { kind: "transaction", action };
	const number = parser.keyword(SET_SNAPSHOT) ? numberRule(parser) : undefined;
	return number?.value.type === "uint64" ? { kind: "transaction", action: "set_snapshot", snapshot: number.value.value } : undefined;
});

const USE = keyword("USE");

export const useRule: Rule<UseQuery> = rule("USE query", (parser) => {
	const database = parser.keyword(USE) ? nameRule(parser) : undefined;
	return database === undefined ? undefined : { kind: "use", database };
});

const EXTERNAL_DDL_FROM = keyword("EXTERNAL DDL FROM");

/** `EXTERNAL DDL FROM …` is known but not supported: no such statement is ever accepted. */
export const externalDdlRule = rule<never>("EXTERNAL DDL query", (parser) => {
	if (parser.keyword(EXTERNAL_DDL_FROM)) callRule(parser);
	return undefined;
});
