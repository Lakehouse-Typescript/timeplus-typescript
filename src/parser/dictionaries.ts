import type { DictionaryAttribute, DictionaryDefinition, Expression, KeyValueFunction, KeyValuePair, SettingChange } from "./ast.ts";
import { ternaryRule } from "./columns.ts";
import { typeRule } from "./data-type.ts";
import { nameRule } from "./identifiers.ts";
import { Token } from "./lexer.ts";
import { arrayOfLiteralsRule, literalRule } from "./literals.ts";
import { keyword, list, noSeparator, type Parser, parseClauses, type Rule, rule } from "./parser.ts";
import { parseSettingChange } from "./settings.ts";
import { callRule } from "./simple-expressions.ts";

/** Attributes, source and layout of dictionaries, and pairs of keys and values, which other statements have, too. */

const quietToken = (parser: Parser, type: number): boolean => parser.silently(() => parser.token(type));

/** Reads something between brackets that messages do not mention. */
function inBrackets<T>(parser: Parser, inner: Rule<T>): T | undefined {
	if (!quietToken(parser, Token.OpeningRoundBracket)) return undefined;
	const result = inner(parser);
	return result !== undefined && quietToken(parser, Token.ClosingRoundBracket) ? result : undefined;
}

const toIdentifier = (name: string | undefined): Expression | undefined =>
	name === undefined ? undefined : { kind: "identifier", parts: [name] };

/** `key value` or `key(…)` */
export const pairRule: Rule<KeyValuePair> = rule("key-value pair", (parser) => {
	const key = nameRule(parser)?.toLowerCase();
	if (key === undefined) return undefined;
	const value = callRule(parser) ?? literalRule(parser) ?? toIdentifier(nameRule(parser)) ?? inBrackets(parser, pairsRule);
	return value && { kind: "pair", key, value };
});
const pairs = list(pairRule, noSeparator);

/** Pairs that just follow each other. */
export const pairsRule: Rule<KeyValuePair[]> = rule("list of pairs", (parser) => pairs(parser));

const keyValueFunction = (needBrackets: boolean): Rule<KeyValueFunction> =>
	rule("function with key-value arguments", (parser) => {
		const name = nameRule(parser)?.toLowerCase();
		if (name === undefined) return undefined;
		const hasBrackets = parser.type === Token.OpeningRoundBracket;
		if (!hasBrackets && needBrackets) return undefined;
		const args = hasBrackets ? inBrackets(parser, pairsRule) : pairsRule(parser);
		return args && { kind: "key_value_function", name, pairs: args, ...(!hasBrackets && { noBrackets: true }) };
	});

/** `NAME(key value …)` */
export const keyValueFunctionRule = keyValueFunction(true);
const layoutFunctionRule = keyValueFunction(false);

/** The two values of `MIN a MAX b`; they come in any order. */
function parseMinMax<T>(parser: Parser, toValue: (node: Expression) => T | undefined): { min?: T; max?: T } | undefined {
	const found = pairsRule(parser);
	if (found?.length !== 2) return undefined;
	const result: { min?: T; max?: T } = {};
	for (const { key, value } of found) {
		if ((key !== "min" && key !== "max") || Array.isArray(value)) return undefined;
		const next = toValue(value);
		if (next === undefined) return undefined;
		result[key] = next;
	}
	return result;
}

const toUnsigned = (node: Expression): bigint | undefined =>
	node.kind === "literal" && node.value.type === "uint64" ? node.value.value : undefined;

const lifetimeRule = rule<NonNullable<DictionaryDefinition["lifetime"]>>("lifetime definition", (parser) => {
	const only = literalRule(parser);
	if (only) {
		const max = toUnsigned(only);
		return max === undefined ? undefined : { min: 0n, max };
	}
	const range = parseMinMax(parser, toUnsigned);
	return range?.max === undefined ? undefined : { min: range.min ?? 0n, max: range.max };
});

const rangeRule = rule<NonNullable<DictionaryDefinition["range"]>>("range definition", (parser) => {
	const { min, max } = parseMinMax(parser, (node) => (node.kind === "identifier" ? node.parts[0] : undefined)) ?? {};
	return min && max ? { min, max } : undefined;
});

const layoutRule = rule<NonNullable<DictionaryDefinition["layout"]>>("layout definition", (parser) => {
	const node = layoutFunctionRule(parser);
	if (!node || (node.noBrackets && node.pairs.length > 0)) return undefined;
	return { type: node.name, parameters: node.pairs, brackets: !node.noBrackets };
});

const settingsRule: Rule<SettingChange[]> = rule("settings definition", (parser) => {
	const changes: SettingChange[] = [];
	do {
		const change = parseSettingChange(parser);
		if (!change) return undefined;
		changes.push(change);
	} while (quietToken(parser, Token.Comma));
	return changes;
});

const PRIMARY_KEY = keyword("PRIMARY KEY");
const SOURCE = keyword("SOURCE");
const LIFETIME = keyword("LIFETIME");
const LAYOUT = keyword("LAYOUT");
const RANGE = keyword("RANGE");
const SETTINGS = keyword("SETTINGS");
const nameList = list((parser) => nameRule(parser), undefined, false);

function parsePrimaryKey(parser: Parser): string[] | undefined {
	const hasBracket = parser.token(Token.OpeningRoundBracket);
	const names = nameList(parser);
	return names && hasBracket && !parser.token(Token.ClosingRoundBracket) ? undefined : names;
}

/** What follows the attributes. */
export const dictionaryRule: Rule<DictionaryDefinition> = rule("dictionary definition", (parser) => {
	const node: DictionaryDefinition = { kind: "dictionary" };
	if (parser.quietKeyword(PRIMARY_KEY)) {
		const names = parsePrimaryKey(parser);
		if (!names) return undefined;
		node.primaryKey = names.map((name) => ({ kind: "identifier", parts: [name] }));
	}
	const part =
		<K extends "source" | "lifetime" | "layout" | "range" | "settings">(name: K, inner: Rule<NonNullable<DictionaryDefinition[K]>>) =>
		(parser: Parser): boolean => {
			const found = inBrackets(parser, inner);
			if (found) node[name] = found;
			return found !== undefined;
		};
	const isComplete = parseClauses(parser, [
		[SOURCE, part("source", keyValueFunctionRule)],
		[LIFETIME, part("lifetime", lifetimeRule)],
		[LAYOUT, part("layout", layoutRule)],
		[RANGE, part("range", rangeRule)],
		[SETTINGS, part("settings", settingsRule)],
	]);
	return isComplete ? node : undefined;
});

const DEFAULT = keyword("DEFAULT");
const EXPRESSION = keyword("EXPRESSION");
const flags = [
	[keyword("HIERARCHICAL"), "hierarchical"],
	[keyword("BIDIRECTIONAL"), "bidirectional"],
	[keyword("INJECTIVE"), "injective"],
	[keyword("IS_OBJECT_ID"), "isObjectId"],
] as const;

const attributeRule: Rule<DictionaryAttribute> = rule("attribute declaration", (parser) => {
	const name = nameRule(parser);
	const type = name === undefined ? undefined : typeRule(parser);
	if (!type) return undefined;
	const node: DictionaryAttribute = { kind: "dictionary_attribute", name: name!, type };
	const value =
		(slot: "default" | "expression", parse: (parser: Parser) => Expression | undefined) =>
		(parser: Parser): boolean => {
			const found = parse(parser);
			if (found) node[slot] = found;
			return found !== undefined;
		};
	const isComplete = parseClauses(parser, [
		[DEFAULT, value("default", (parser) => literalRule(parser) ?? arrayOfLiteralsRule(parser))],
		[EXPRESSION, value("expression", ternaryRule)],
		...flags.map(
			([word, slot]) =>
				[
					word,
					() => {
						node[slot] = true;
						return true;
					},
				] as const,
		),
	]);
	return isComplete ? node : undefined;
});
const attributes = list(attributeRule, undefined, false);

export const attributesRule: Rule<DictionaryAttribute[]> = rule("attribute declaration list", (parser) => attributes(parser));
