import { DbError } from "../common/errors.ts";
import type { Expression, FunctionCall, IntervalUnit } from "./ast.ts";
import { formatOneLine } from "./format.ts";
import { Token } from "./lexer.ts";
import { literal } from "./literals.ts";
import { type Keyword, keyword, type Parser, type Rule, rule } from "./parser.ts";

/** Units of time and constants such as `5m`. */

export function call(name: string, ...args: Expression[]): FunctionCall {
	return { kind: "function", name, args };
}

const unitKeywords: readonly [IntervalUnit, readonly Keyword[]][] = (
	[
		["nanosecond", "NS"],
		["microsecond", "MCS"],
		["millisecond", "MS"],
		["second", "SS", "S"],
		["minute", "MI", "N"],
		["hour", "HH"],
		["day", "DD", "D"],
		["week", "WK", "WW"],
		["month", "MM", "M"],
		["quarter", "QQ", "Q"],
		["year", "YYYY", "YY"],
	] as const
).map(([unit, ...short]) => [unit, [unit.toUpperCase(), `SQL_TSI_${unit.toUpperCase()}`, ...short].map(keyword)]);

/** Reads a unit such as `SECOND`, `SQL_TSI_SECOND` or `S`. */
export function parseIntervalKind(parser: Parser): IntervalUnit | undefined {
	for (const [unit, words] of unitKeywords) if (words.some((word) => parser.keyword(word))) return unit;
	return undefined;
}

/** Units behind a number without a space. Here the case matters: `m` is a minute and `M` a month. */
const shortUnits: Readonly<Record<string, IntervalUnit>> = {
	ns: "nanosecond",
	us: "microsecond",
	ms: "millisecond",
	s: "second",
	m: "minute",
	h: "hour",
	d: "day",
	w: "week",
	M: "month",
	q: "quarter",
	y: "year",
};

/** `5s`, `-1h`, `+2d` */
export const shortIntervalRule: Rule<FunctionCall> = rule("interval alias expression", (parser) => {
	if (!parser.isValid()) return undefined;
	const start = parser.pos;
	const negative = parser.type === Token.Minus;
	if (negative || parser.type === Token.Plus) parser.pos++;
	const parts = parser.type === Token.BareWord ? /^(\d+)(\D+)$/.exec(parser.text) : undefined;
	const unit = parts && Object.hasOwn(shortUnits, parts[2]!) ? shortUnits[parts[2]!] : undefined;
	if (!unit) return undefined;
	const value = BigInt.asIntN(64, BigInt(parts![1]!));
	parser.pos++;
	const node = call(
		`to_interval_${unit}`,
		literal(negative ? { type: "int64", value: -value } : { type: "uint64", value: BigInt.asUintN(64, value) }),
	);
	node.codeName = parser.textSince(start);
	return node;
});

/** The call that `INTERVAL value unit` stands for. */
export function intervalCall(unit: IntervalUnit, value: Expression): FunctionCall {
	const node = call(`to_interval_${unit}`, value);
	node.codeName = `INTERVAL ${formatOneLine(value)} ${unit.toUpperCase()}`;
	return node;
}

/** Function for `EXTRACT(unit FROM …)`. */
export function extractFunctionName(unit: IntervalUnit): string {
	if (unit === "week") {
		throw new DbError("SYNTAX_ERROR", "The syntax 'EXTRACT(WEEK FROM date)' is not supported, cannot extract the number of a week");
	}
	return unit === "day" ? "to_day_of_month" : `to_${unit}`;
}
