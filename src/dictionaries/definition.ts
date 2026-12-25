import { DbError } from "../common/errors.ts";
import { executeFunction, findFunction, resolveReturnType } from "../functions/function.ts";
import { evaluateSync } from "../interpreter/constant.ts";
import type { QueryContext } from "../interpreter/context.ts";
import { valueKindName, valueToText } from "../interpreter/convert-value.ts";
import { literalToValue, literalType } from "../interpreter/literal.ts";
import type { CreateQuery, DictionaryAttribute, DictionaryDefinition, Expression, LiteralValue, SettingChange } from "../parser/ast.ts";
import { formatNode } from "../parser/index.ts";
import type { TableId } from "../storage/table.ts";
import { type DataType, isDecimal, isFloat, isInteger, makeType } from "../types/index.ts";
import { Options } from "./config.ts";
import { complexNameOf, findLayout } from "./layouts/registry.ts";
import { checkSourceExists } from "./sources/registry.ts";
import { type AttributeDefinition, DictionaryStructure, type StructureDefinition } from "./structure.ts";

/** All that a dictionary is made with. */
export interface DictionaryConfig {
	/** The name that messages have for it. */
	readonly name: string;
	/** Where names without a database are looked up. */
	readonly database: string;
	readonly structure: DictionaryStructure;
	/** Name of the layout in lower case; that for complex keys if the key is one. */
	readonly layout: string;
	readonly layoutOptions: Options;
	readonly source: string;
	readonly sourceOptions: Options;
	/** Settings for the queries that the source asks. */
	readonly sourceSettings: ReadonlyMap<string, string>;
	/** Settings of the dictionary. */
	readonly settings: ReadonlyMap<string, string>;
	/** Seconds after which it is loaded again; both are 0 if never. */
	readonly lifetime: { readonly min: number; readonly max: number };
	/** The definition says something about it. */
	readonly hasLifetime: boolean;
	/** Loading fails if the source has no rows. */
	readonly needsRows?: boolean;
	/** Somebody who runs the server wrote it, and not a query, so that it may read any file and run programs. */
	readonly isTrusted?: boolean;
}

/** A dictionary before it is loaded. What is wrong with one from a file shows only when it is looked at. */
export interface DictionaryDescription {
	readonly structure: DictionaryStructure;
	readonly config: DictionaryConfig;
}

function incorrect(message: string): never {
	throw new DbError("INCORRECT_DICTIONARY_DEFINITION", message);
}

/** The text of a constant without quotes. */
const textOf = (value: LiteralValue): string => {
	const type = literalType(value);
	return value.type === "string" ? value.value : valueToText(literalToValue(value, type), type);
};

const withoutLifetime = new Set(["direct", "complex_key_direct", "hybrid_hash_cache"]);

function checkIsComplete({ layout, lifetime, primaryKey, source }: DictionaryDefinition): void {
	if (!layout) incorrect("Cannot create dictionary with empty layout");
	if (!lifetime && !withoutLifetime.has(layout.type)) incorrect("Cannot create dictionary with empty lifetime");
	if (!primaryKey) incorrect("Cannot create dictionary without primary key");
	if (!source) incorrect("Cannot create dictionary with empty source");
}

function attributeOf(node: DictionaryAttribute, type: DataType): AttributeDefinition {
	const { name, expression, default: other, hierarchical = false, bidirectional = false, injective = false } = node;
	let text = "";
	if (expression)
		text = expression.kind === "literal" && expression.value.type === "string" ? expression.value.value : formatNode(expression);
	const nullValue = other?.kind === "literal" ? textOf(other.value) : "";
	return { name, type, nullValue, expression: text, hierarchical, bidirectional, injective };
}

/** The value of a pair in `SOURCE`. Functions are called without arguments, as `tcp_port()`. */
function sourceText(node: Expression, context: QueryContext): string {
	if (node.kind === "identifier") return node.parts.join(".");
	if (node.kind === "literal") return textOf(node.value);
	if (node.kind !== "function") {
		return incorrect("Incorrect ASTPair contains wrong value, should be literal, identifier or list");
	}
	const definition = findFunction(node.name);
	if (!definition) evaluateSync(node, context);
	const type = resolveReturnType(definition!, [], context);
	const value = executeFunction(definition!, [], type, 1, context).get(0);
	return typeof value === "string" ? value : valueToText(value, type);
}

function layoutText(node: Expression): string {
	if (node.kind !== "literal") {
		throw new DbError("BAD_ARGUMENTS", `Dictionary layout parameter value must be a literal, got '${formatNode(node)}' instead`);
	}
	if (["uint64", "float64", "string", "bool"].includes(node.value.type)) return textOf(node.value);
	const type = literalType(node.value);
	const kind = valueKindName(literalToValue(node.value, type), type).toLowerCase();
	throw new DbError("BAD_ARGUMENTS", `Dictionary layout parameter value must be an bool, uint64, float64 or string, got '${kind}' instead`);
}

const settingsMap = (changes: readonly SettingChange[] = []): Map<string, string> =>
	new Map(changes.map(({ name, value }) => [name, textOf(value)]));

const isNumber = (type: DataType): boolean => isInteger(type) || type.id === "bool" || isFloat(type) || isDecimal(type);

/** Checks a `CREATE DICTIONARY` and takes from it what the dictionary needs. */
export function readDefinition(query: CreateQuery, id: TableId, context: QueryContext): DictionaryConfig {
	const { dictionary, attributes = [] } = query;
	if (!dictionary) return incorrect("Cannot convert dictionary to configuration from non-dictionary AST.");
	checkIsComplete(dictionary);
	const { primaryKey, layout, source, lifetime, range, settings } = dictionary;
	const name = `${id.database}.${id.name}`;
	const keyNames = primaryKey!.map((node) => (node.kind === "identifier" ? node.parts.join(".") : formatNode(node)));
	let layoutName = layout!.type;
	let { isComplex } = findLayout(layoutName);

	const known = new Map(attributes.map((node) => [node.name, attributeOf(node, makeType(node.type))]));
	for (const key of keyNames) if (!known.has(key)) incorrect(`Unknown key attribute '${key}'`);
	if (!isComplex && (keyNames.length > 1 || !isNumber(known.get(keyNames[0]!)!.type))) {
		const complex = complexNameOf(layoutName);
		if (!complex) return incorrect(`Primary key for simple dictionary '${layoutName}' must contain exactly one numeric element`);
		layoutName = complex;
		// The dictionary is shown and kept with the layout that it really has.
		dictionary.layout = { ...layout!, type: complex };
		isComplex = true;
	}
	if (isComplex && attributes.length < keyNames.length) incorrect("Primary key fields count is more, than dictionary attributes count.");
	const key = keyNames.map((part) => known.get(part)!);
	const layoutOptions = Options.of("dictionary.layout", layout!.brackets ? (layout!.parameters ?? []) : [], layoutText);
	checkSourceExists(source!.name, name);
	const sourceOptions = Options.of(`dictionary.source.${source!.name}`, source!.pairs, (node) => sourceText(node, context));

	const structure: StructureDefinition = {
		...(isComplex ? { key } : { id: { name: key[0]!.name, expression: key[0]!.expression } }),
		attributes: attributes.filter((node) => !keyNames.includes(node.name)).map((node) => attributeOf(node, makeType(node.type))),
		range: range && readRange(range, known),
		keyIsReadable: layoutName === "ip_trie" && layoutOptions.flag("access_to_key_from_attributes", false),
	};
	return {
		name,
		database: id.database,
		structure: new DictionaryStructure(structure, id.name),
		layout: layoutName,
		layoutOptions,
		source: source!.name,
		sourceOptions,
		sourceSettings: settingsMap(settings),
		settings: layout!.brackets ? settingsMap(settings) : new Map(),
		lifetime: { min: Number(lifetime?.min ?? 0), max: Number(lifetime?.max ?? 0) },
		hasLifetime: lifetime !== undefined,
	};
}

function readRange(range: { min: string; max: string }, known: ReadonlyMap<string, AttributeDefinition>): StructureDefinition["range"] {
	const min = known.get(range.min);
	if (!min) return incorrect(`MIN ${range.min} attribute is not defined in the dictionary attributes`);
	// Proton takes the type of the start for the end too, whatever the statement says about that.
	return { min, max: { ...min, name: range.max } };
}
