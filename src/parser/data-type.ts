import type { TypeArgument, TypeNode } from "../types/factory.ts";
import type { Expression, LiteralValue } from "./ast.ts";
import { formatOneLine } from "./format.ts";
import { compoundNameRule, nameRule } from "./identifiers.ts";
import { Token } from "./lexer.ts";
import { anyCollectionRule, literalRule, numberRule, stringRule, unsignedIntegerRule } from "./literals.ts";
import { describe, keyword, namedKeyword, type Parser, type Rule, rule } from "./parser.ts";
import { backQuoteIfNeeded, formatLiteral, quoteString } from "./quoting.ts";
import { binaryOperators, callRule } from "./simple-expressions.ts";

/** Types as they are written in queries: `array(nullable(string))`. */

// Names of several words, for compatibility with the SQL standard and MySQL

const words = (...texts: string[]) => texts.map((text) => ({ text, keyword: keyword(text) }));
const nationalSuffixes = words("CHARACTER LARGE OBJECT", "CHARACTER VARYING", "CHAR VARYING", "CHARACTER", "CHAR");
const characterSuffixes = words("LARGE OBJECT", "VARYING");
const doubleSuffixes = words("PRECISION");
const integerSuffixes = words("SIGNED", "UNSIGNED");

function suffixesOf(name: string): typeof doubleSuffixes {
	if (name === "NATIONAL") return nationalSuffixes;
	if (name === "BINARY" || name === "CHARACTER" || name === "CHAR" || name === "NCHAR") return characterSuffixes;
	if (name === "DOUBLE") return doubleSuffixes;
	return name.includes("INT") ? integerSuffixes : [];
}

function parseTypeName(parser: Parser): string | undefined {
	let name = nameRule(parser);
	if (name === undefined) return undefined;
	if (parser.options.clickhouseCompatible) {
		name = name.toLowerCase();
		if (name === "lowcardinality") name = "low_cardinality";
		else if (name === "fixedstring") name = "fixed_string";
	}
	const upper = name.toUpperCase();
	const suffix = suffixesOf(upper).find((other) => parser.quietKeyword(other.keyword));
	return suffix ? `${upper} ${suffix.text}` : name;
}

// Arguments

function valueArgument(value: LiteralValue): TypeArgument {
	switch (value.type) {
		case "string":
			return { kind: "string", value: value.value };
		case "uint64":
		case "int64":
		case "float64":
			return { kind: "number", value: Number(value.value), text: formatLiteral(value) };
		case "array":
			return { kind: "array", elements: value.value.map(valueArgument) };
		default:
			return { kind: "expression", expression: { kind: "literal", value } };
	}
}

const toArgument = (node: Expression): TypeArgument =>
	node.kind === "literal" && node.alias === undefined ? valueArgument(node.value) : { kind: "expression", expression: node };

const enumElements = binaryOperators([["=", "equals"]], literalRule);

/** `'name' = 1` or any constant */
function parseConstant(parser: Parser): TypeArgument | undefined {
	const node = enumElements(parser) ?? anyCollectionRule(parser, false);
	if (node?.kind === "function") {
		const [name, value] = node.args;
		if (name?.kind === "literal" && name.value.type === "string" && value?.kind === "literal") {
			const number = value.value;
			if (number.type === "uint64" || number.type === "int64") {
				return { kind: "equals", key: name.value.value, value: Number(number.value), quoted: true };
			}
		}
	}
	return node && toArgument(node);
}

const equalsDescription = describe("equals operator");

/** The number behind `=`; the name in front of it was read. */
function parseParameterValue(parser: Parser, key: string): TypeArgument | undefined {
	const number = numberRule(parser);
	if (!number) return undefined;
	const { value } = number;
	return value.type === "float64"
		? { kind: "expression", expression: { kind: "function", name: "equals", args: [{ kind: "identifier", parts: [key] }, number] } }
		: { kind: "equals", key, value: Number((value as { value: bigint }).value) };
}

/** `max_types = 10` */
const dynamicArgumentRule: Rule<TypeArgument> = rule("Dynamic data type optional argument", (parser) => {
	const key = nameRule(parser);
	if (key === undefined) return undefined;
	if (parser.type !== Token.Equals) {
		parser.expect(equalsDescription);
		return undefined;
	}
	parser.pos++;
	return parseParameterValue(parser, key);
});

const SKIP = namedKeyword("SKIP");
const REGEXP = namedKeyword("REGEXP");

/** `max_dynamic_paths = 10`, `path type`, `SKIP path`, `SKIP REGEXP 'pattern'` */
const jsonArgumentRule: Rule<TypeArgument> = rule("JSON data type optional argument", (parser) => {
	if (parser.quietKeyword(SKIP)) {
		if (parser.quietKeyword(REGEXP)) {
			const pattern = stringRule(parser);
			return pattern === undefined ? undefined : { kind: "skip", pattern };
		}
		const path = compoundNameRule(parser);
		return path && { kind: "skip", path: path.parts.join("."), parts: path.parts };
	}
	const path = compoundNameRule(parser);
	if (!path) return undefined;
	const name = path.parts.join(".");
	if (parser.type === Token.Equals) {
		parser.pos++;
		return parseParameterValue(parser, name);
	}
	const type = typeRule(parser);
	return type && { kind: "named", name, type };
});

/** `name type` */
export const nameAndTypeRule: Rule<{ name: string; type: TypeNode }> = rule("name and type pair", (parser) => {
	const name = nameRule(parser);
	const type = name === undefined ? undefined : typeRule(parser);
	return type && { name: name!, type };
});

function parseTypeArgument(parser: Parser): TypeArgument | undefined {
	const type = typeRule(parser);
	return type && { kind: "type", type };
}

function parseNamedArgument(parser: Parser): TypeArgument | undefined {
	const pair = nameAndTypeRule(parser);
	return pair && { kind: "named", ...pair };
}

/** The function of an aggregate state, such as `quantile(0.9)`. It is taken for a type if its parameters could be those of a type. */
function parseAggregateFunction(parser: Parser): TypeArgument | undefined {
	const node = callRule(parser);
	if (!node) {
		const name = nameRule(parser);
		return name === undefined ? undefined : { kind: "type", type: { name } };
	}
	const args = node.args.map(toArgument);
	const isPlain = !node.parameters && !node.window && node.windowName === undefined && node.codeName === undefined;
	if (!isPlain || args.some((arg) => arg.kind === "expression")) return { kind: "expression", expression: node };
	return { kind: "type", type: { name: node.name, args } };
}

/** Reads the argument with the number `index` of a type. */
function parseArgument(parser: Parser, name: string, index: number, hasVersion: boolean): TypeArgument | undefined {
	switch (name) {
		case "dynamic":
			return dynamicArgumentRule(parser);
		case "json":
			return jsonArgumentRule(parser);
		case "nested":
			return parseNamedArgument(parser);
		case "tuple":
			return parseNamedArgument(parser) ?? parseTypeArgument(parser);
		case "aggregate_function":
		case "simple_aggregate_function": {
			if (index === 0 && name === "aggregate_function") {
				const version = unsignedIntegerRule(parser);
				if (version !== undefined) return { kind: "number", value: Number(version), text: String(version) };
			}
			return index === (hasVersion ? 1 : 0) ? parseAggregateFunction(parser) : parseTypeArgument(parser);
		}
		default:
			return parseConstant(parser) ?? parseTypeArgument(parser);
	}
}

export const typeRule: Rule<TypeNode> = rule("data type", (parser) => {
	const name = parseTypeName(parser);
	if (name === undefined) return undefined;
	// The last element of a tuple can have a comma behind it.
	if (parser.type === Token.Comma) {
		parser.pos++;
		if (parser.type !== Token.ClosingRoundBracket) parser.pos--;
	}
	if (parser.type !== Token.OpeningRoundBracket) return { name };
	parser.pos++;
	const args: TypeArgument[] = [];
	for (;;) {
		if (args.length > 0) {
			if (parser.type !== Token.Comma) break;
			parser.pos++;
		}
		const arg = parseArgument(parser, name, args.length, args[0]?.kind === "number");
		if (!arg) break;
		args.push(arg);
	}
	if (parser.type !== Token.ClosingRoundBracket) return undefined;
	parser.pos++;
	return { name, args };
});

// Printing

function formatArgument(arg: TypeArgument, isFunction: boolean): string {
	switch (arg.kind) {
		case "type":
			return formatType(arg.type, isFunction);
		case "named":
			return `${backQuoteIfNeeded(arg.name)} ${formatType(arg.type)}`;
		case "number":
			return arg.text;
		case "string":
			return quoteString(arg.value);
		case "array":
			return `[${arg.elements.map((element) => formatArgument(element, false)).join(", ")}]`;
		case "equals":
			return `${arg.quoted ? quoteString(arg.key) : arg.key} = ${arg.value}`;
		case "skip":
			if (arg.pattern !== undefined) return `SKIP REGEXP ${quoteString(arg.pattern)}`;
			return `SKIP ${(arg.parts ?? arg.path!.split(".")).map(backQuoteIfNeeded).join(".")}`;
		case "expression":
			return formatOneLine(arg.expression);
	}
}

/** Text of a type. A type without arguments has no brackets; a function has them if they were written. */
export function formatType({ name, args }: TypeNode, isFunction = false): string {
	if (!args || (args.length === 0 && !isFunction)) return name;
	const isAggregate = name === "aggregate_function" || name === "simple_aggregate_function";
	const functionAt = isAggregate ? (args[0]?.kind === "number" ? 1 : 0) : -1;
	return `${name}(${args.map((arg, i) => formatArgument(arg, i === functionAt)).join(", ")})`;
}
