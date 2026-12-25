import { DbError } from "../common/errors.ts";
import type { EmitClause, Expression } from "./ast.ts";
import { expressionRule } from "./expressions.ts";
import { type Keyword, keyword, type Parser, type Rule, rule } from "./parser.ts";
import { intervalRule } from "./simple-expressions.ts";
import { syntaxError } from "./syntax-error.ts";

/** The `EMIT` clause, which says when a streaming query gives results. */

const modes = [
	[keyword("STREAM"), "stream"],
	[keyword("CHANGELOG"), "changelog"],
	[keyword("DELTA"), "delta"],
] as const;

const LAST = keyword("LAST");
const ON = keyword("ON");
const PROCTIME = keyword("PROCTIME");
const AFTER_SESSION_CLOSE = keyword("AFTER SESSION CLOSE");
const AFTER_KEY_EXPIRE = keyword("AFTER KEY EXPIRE");
const IDENTIFIED_BY = keyword("IDENTIFIED BY");
const WITH_MAXSPAN = keyword("WITH MAXSPAN");
const WITH_ONLY_MAXSPAN = keyword("WITH ONLY MAXSPAN");
const WITH_DELAY = keyword("WITH DELAY");
const AND_TIMEOUT = keyword("AND TIMEOUT");
const AFTER_WINDOW_CLOSE = keyword("AFTER WINDOW CLOSE");
const AFTER_WATERMARK = keyword("AFTER WATERMARK");
const PERIODIC = keyword("PERIODIC");
const REPEAT = keyword("REPEAT");
const ON_UPDATE = keyword("ON UPDATE");
const WITH_BATCH = keyword("WITH BATCH");
const PER_EVENT = keyword("PER EVENT");
const TIMEOUT = keyword("TIMEOUT");

type Session = NonNullable<EmitClause["session"]>;

/** The columns of `IDENTIFIED BY time` or `IDENTIFIED BY (time, start, end)`, where start can be `true` and end `false`. */
function sessionColumns(node: Expression): Pick<Session, "timeColumn" | "startColumn" | "endColumn"> {
	const wrongElement = (which: string, what: string): never => {
		throw syntaxError(`The ${which} element in \`IDENTIFIED BY\` tuple is expected be a column identifier${what}`);
	};
	const elements = node.kind === "function" && node.name === "tuple_cast" ? node.args : [node];
	if (elements.length !== 1 && elements.length !== 3) {
		throw syntaxError(
			`\`IDENTIFIED BY\` tuple is expected to have 1 or 3 columns in \`EMIT AFTER SESSION CLOSE\`, got ${elements.length} elements`,
		);
	}
	const [timeColumn, start, end] = elements;
	if (timeColumn!.kind !== "identifier") wrongElement("first", "");
	const columns: ReturnType<typeof sessionColumns> = { timeColumn: timeColumn! };
	for (const [column, key, which, constant] of [
		[start, "startColumn", "second", true],
		[end, "endColumn", "third", false],
	] as const) {
		if (!column) break;
		if (column.kind === "identifier") columns[key] = column;
		else if (column.kind !== "literal" || column.value.type !== "bool" || column.value.value !== constant) {
			wrongElement(which, ` or \`${constant}\` literal`);
		}
	}
	return columns;
}

function parseSession(parser: Parser, node: EmitClause): boolean {
	const session: Partial<Session> & { onlyMaxSpan: boolean } = { onlyMaxSpan: false };
	if (parser.keyword(IDENTIFIED_BY)) {
		const columns = expressionRule(parser);
		if (!columns) return false;
		Object.assign(session, sessionColumns(columns));
	}
	if (!parser.keyword(WITH_MAXSPAN)) {
		if (!parser.keyword(WITH_ONLY_MAXSPAN)) return false;
		session.onlyMaxSpan = true;
	}
	const maxSpan = intervalRule(parser);
	if (!maxSpan) return false;
	node.session = { ...session, maxSpan };
	return parseInterval(parser, node, AND_TIMEOUT, "timeout");
}

/** Reads an interval behind a keyword, if the keyword is there. */
function parseInterval(parser: Parser, node: EmitClause, word: Keyword, key: "delay" | "timeout" | "batch"): boolean {
	if (!parser.keyword(word)) return true;
	const interval = intervalRule(parser);
	if (interval) node[key] = interval;
	return interval !== undefined;
}

/** What makes the query give results; `undefined` if the text is wrong, `false` if there is nothing. */
function parseTrigger(parser: Parser, node: EmitClause): boolean | undefined {
	if (parser.keyword(AFTER_WINDOW_CLOSE) || parser.keyword(AFTER_WATERMARK)) {
		node.afterWindowClose = true;
		return true;
	}
	if (parser.keyword(PERIODIC)) {
		const interval = intervalRule(parser);
		if (!interval) return undefined;
		if (parser.keyword(REPEAT)) node.repeat = true;
		else if (parser.keyword(ON_UPDATE)) {
			node.batch = interval;
			node.onUpdate = true;
			return true;
		}
		node.periodic = interval;
		return true;
	}
	if (parser.keyword(ON_UPDATE)) {
		node.onUpdate = true;
		return parseInterval(parser, node, WITH_BATCH, "batch") || undefined;
	}
	if (!parser.keyword(PER_EVENT)) return false;
	node.perEvent = true;
	return true;
}

/** Reads what stands behind the word `EMIT`. */
export const emitRule: Rule<EmitClause> = rule("Emit query", (parser) => {
	const node: EmitClause = { kind: "emit" };
	const mode = modes.find(([word]) => parser.keyword(word))?.[1];
	if (mode) node.mode = mode;
	if (parser.keyword(LAST)) {
		if (mode && mode !== "stream") throw new DbError("NOT_IMPLEMENTED", "EMIT LAST clause only supports `STREAM` EMIT");
		const interval = intervalRule(parser);
		if (!interval) return undefined;
		node.last = interval;
		if (parser.keyword(ON)) {
			if (!parser.keyword(PROCTIME)) throw syntaxError("Expect 'PROCTIME' after 'ON' in EMIT LAST clause");
			node.onProcessingTime = true;
		}
		return node;
	}
	if (parser.keyword(AFTER_SESSION_CLOSE) || parser.keyword(AFTER_KEY_EXPIRE)) return parseSession(parser, node) ? node : undefined;
	const hasTrigger = parseTrigger(parser, node);
	if (hasTrigger === undefined) return undefined;
	if (!hasTrigger) return parseInterval(parser, node, TIMEOUT, "timeout") ? node : undefined;
	return parseInterval(parser, node, WITH_DELAY, "delay") && parseInterval(parser, node, AND_TIMEOUT, "timeout") ? node : undefined;
});
