import { DbError } from "../common/errors.ts";
import type { LiteralValue, SetQuery, SettingChange } from "./ast.ts";
import { compoundNameRule } from "./identifiers.ts";
import { Token } from "./lexer.ts";
import { anyCollectionRule, literalRule, stringRule } from "./literals.ts";
import { keyword, type Parser, type Rule, rule } from "./parser.ts";
import { formatLiteral, quoteString } from "./quoting.ts";
import { callRule } from "./simple-expressions.ts";

/** `SET name = value, …` and the `SETTINGS` clause of other statements. */

/** A constant or a map of strings: `{'a': 'b'}` */
const settingValueRule: Rule<LiteralValue> = rule("literal or map", (parser, hint) => {
	const constant = literalRule(parser, hint);
	if (constant) return constant.value;
	if (!parser.token(Token.OpeningCurlyBrace)) return undefined;
	const pairs: [LiteralValue, LiteralValue][] = [];
	while (!parser.token(Token.ClosingCurlyBrace)) {
		if (pairs.length > 0 && !parser.token(Token.Comma)) return undefined;
		const key = stringRule(parser, hint);
		if (key === undefined || !parser.token(Token.Colon)) return undefined;
		const value = stringRule(parser, hint);
		if (value === undefined) return undefined;
		pairs.push([
			{ type: "string", value: key },
			{ type: "string", value },
		]);
	}
	return { type: "map", value: pairs };
});

/** Text of a constant as the value of a query parameter: maps are written as `{'a':1}`. */
function parameterText(value: LiteralValue): string {
	if (value.type === "array") return `[${value.value.map(parameterText).join(", ")}]`;
	if (value.type === "tuple") return `(${value.value.map(parameterText).join(", ")})`;
	if (value.type === "map") return `{${value.value.map(([key, item]) => `${parameterText(key)}:${parameterText(item)}`).join(", ")}}`;
	return value.type === "string" ? quoteString(value.value) : formatLiteral(value);
}

/** Reads the value of a query parameter: a name, which stands for itself, or a constant. */
function parseParameterText(parser: Parser): string | undefined {
	const name = compoundNameRule(parser);
	if (name) return name.parts.join(".");
	const constant = literalRule(parser);
	if (constant) return constant.value.type === "string" ? constant.value.value : formatLiteral(constant.value);
	const collection = anyCollectionRule(parser);
	return collection && parameterText(collection.value);
}

const DEFAULT = keyword("DEFAULT");

type Setting = SettingChange | { parameter: string; value: string };

/** Reads what stands behind `name =`. */
function parseSettingValue(parser: Parser, name: string): Setting | undefined {
	if (name.startsWith("param_")) {
		const parameter = name.slice("param_".length);
		if (parameter === "") throw new DbError("BAD_ARGUMENTS", "Parameter name cannot be empty");
		const value = parseParameterText(parser);
		return value === undefined ? undefined : { parameter, value };
	}
	if (parser.keyword(DEFAULT)) return { name, value: { type: "null" }, isDefault: true };
	return parsePlainValue(parser, name);
}

/** A constant or the definition of a disk: `disk(type = 's3', …)`. */
function parsePlainValue(parser: Parser, name: string): SettingChange | undefined {
	const call = callRule(parser);
	if (call?.name === "disk") return { name, value: { type: "null" }, functionValue: call };
	const value = settingValueRule(parser);
	return value && { name, value };
}

function parseSettingName(parser: Parser): string | undefined {
	const name = compoundNameRule(parser)?.parts.join(".");
	return name !== undefined && parser.token(Token.Equals) ? name : undefined;
}

/** Reads `name = value` without parameters and defaults. */
export function parseSettingChange(parser: Parser): SettingChange | undefined {
	const name = parseSettingName(parser);
	return name === undefined ? undefined : parsePlainValue(parser, name);
}

function parseSettings(parser: Parser): SetQuery | undefined {
	const query: SetQuery = { kind: "set", changes: [] };
	do {
		const name = parseSettingName(parser);
		const setting = name === undefined ? undefined : parseSettingValue(parser, name);
		if (!setting) return undefined;
		if (!("parameter" in setting)) query.changes.push(setting);
		else if (!query.parameters?.some(({ name }) => name === setting.parameter)) {
			(query.parameters ??= []).push({ name: setting.parameter, value: setting.value });
		}
	} while (parser.silently(() => parser.token(Token.Comma)));
	return query;
}

/** The settings behind the word `SETTINGS`. */
export const settingsListRule: Rule<SetQuery> = rule("SET query", parseSettings);

const SET = keyword("SET");
const TRANSACTION = keyword("TRANSACTION");

export const setRule: Rule<SetQuery> = rule("SET query", (parser) =>
	parser.keyword(SET) && !parser.keyword(TRANSACTION) ? parseSettings(parser) : undefined,
);
