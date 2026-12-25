import type {
	Assignment,
	ColumnDeclaration,
	ColumnsDefinition,
	ConstraintDeclaration,
	Expression,
	FunctionCall,
	IndexDeclaration,
	StorageDefinition,
	TtlElement,
} from "./ast.ts";
import { formatType, typeRule } from "./data-type.ts";
import { expressionRule, expressions } from "./expressions.ts";
import { nameRule } from "./identifiers.ts";
import { call } from "./intervals.ts";
import { Token } from "./lexer.ts";
import { stringLiteral, stringRule, unsignedIntegerRule } from "./literals.ts";
import { keyword, list, namedKeyword, type Parser, parseClauses, parseMany, type Rule, rule } from "./parser.ts";
import { settingsListRule } from "./settings.ts";
import { callOrNameRule, callRule, conditionRule } from "./simple-expressions.ts";

/** Columns, keys and storage in `CREATE` and `ALTER`. */

const functionOf = (name: string): FunctionCall => ({ ...call(name), noBrackets: true });

/** `condition ? a : b`, or just a condition. */
export const ternaryRule: Rule<Expression> = rule("expression with ternary operator", (parser) => {
	const condition = conditionRule(parser);
	if (!condition || !parser.token(Token.QuestionMark, false)) return condition;
	const then = conditionRule(parser);
	if (!then || !parser.token(Token.Colon)) return undefined;
	const otherwise = conditionRule(parser);
	return otherwise && call("if", condition, then, otherwise);
});

const callWithParametersRule: Rule<FunctionCall> = rule("identifier with parameters", (parser) => callRule(parser));

/** `Engine`, `Engine()` or `Engine(a, b)`. */
export const engineRule: Rule<FunctionCall> = rule("identifier with optional parameters", (parser) => {
	const node = callWithParametersRule(parser);
	if (node) return { ...node, noBrackets: true, ...(node.args.length === 0 && { emptyBrackets: true }) };
	const name = nameRule(parser);
	return name === undefined ? undefined : functionOf(name);
});

const codecList: Rule<FunctionCall[]> = rule("codec declaration list", (parser) => codecs(parser));
const codecs = list(engineRule, undefined, false);

/** What stands behind the word `CODEC`. */
export const codecRule: Rule<FunctionCall> = rule("codec", (parser) => {
	if (!parser.silently(() => parser.token(Token.OpeningRoundBracket))) return undefined;
	const args = codecList(parser);
	return args && parser.silently(() => parser.token(Token.ClosingRoundBracket)) ? call("CODEC", ...args) : undefined;
});

// Columns

const DEFAULT = keyword("DEFAULT");
const MATERIALIZED = keyword("MATERIALIZED");
const ALIAS = keyword("ALIAS");
const EPHEMERAL = namedKeyword("EPHEMERAL");
const AUTO_INCREMENT = namedKeyword("AUTO_INCREMENT");
const NULL = keyword("NULL");
const NOT = keyword("NOT");
const COMMENT = keyword("COMMENT");
const CODEC = keyword("CODEC");
const TTL = keyword("TTL");
const REMOVE = keyword("REMOVE");
const TYPE = keyword("TYPE");

export interface ColumnOptions {
	/** The name of the column can have several parts. */
	name?: Rule<string>;
	/** A type is needed even before `COMMENT` and `CODEC`. */
	requireType?: boolean;
	/** `NULL` and `NOT NULL` can follow the type. */
	allowNull?: boolean;
	/** `REMOVE` can follow the name. */
	allowRemove?: boolean;
	/** The word `TYPE` has to stand before the type. */
	typeWord?: boolean;
}

function parseDefault(parser: Parser, node: ColumnDeclaration): boolean {
	const words = [
		[DEFAULT, "default"],
		[MATERIALIZED, "materialized"],
		[ALIAS, "alias"],
	] as const;
	for (const [word, type] of words) {
		if (!parser.keyword(word)) continue;
		const expression = ternaryRule(parser);
		if (!expression) return false;
		node.default = { type, expression };
		return true;
	}
	if (parser.keyword(EPHEMERAL)) {
		const expression = ternaryRule(parser) ?? (node.type && call("defaultValueOfTypeName", stringLiteral(formatType(node.type))));
		if (!expression) return false;
		node.default = { type: "ephemeral", expression };
	} else if (parser.keyword(AUTO_INCREMENT)) {
		node.default = { type: "auto_increment" };
		node.type ??= { name: "uint64" };
	}
	return true;
}

export function columnRule(options: ColumnOptions = {}): Rule<ColumnDeclaration> {
	const { requireType = true, allowNull = false, allowRemove = false, typeWord = false } = options;
	return rule("column declaration", (parser) => {
		const name = (options.name ?? nameRule)(parser);
		if (name === undefined) return undefined;
		const node: ColumnDeclaration = { kind: "column", name };
		if (!requireType && parser.peekKeyword(REMOVE)) return allowRemove ? node : undefined;
		const untyped = requireType ? [DEFAULT, MATERIALIZED, ALIAS] : [DEFAULT, MATERIALIZED, ALIAS, COMMENT, CODEC];
		if (!untyped.some((word) => parser.peekKeyword(word))) {
			if (typeWord && !parser.keyword(TYPE)) return undefined;
			const type = typeRule(parser);
			if (!type) return undefined;
			node.type = type;
		}
		if (!parseDefault(parser, node)) return undefined;
		if (requireType && !node.type && !node.default) return undefined;
		if (node.type && allowNull) {
			if (parser.keyword(NOT)) {
				if (!parser.keyword(NULL)) return undefined;
				node.nullable = false;
			} else if (parser.keyword(NULL)) node.nullable = true;
		}
		if (parser.keyword(COMMENT)) {
			const comment = stringRule(parser);
			if (comment === undefined) return undefined;
			node.comment = comment;
		}
		if (parser.keyword(CODEC)) {
			const codec = codecRule(parser);
			if (!codec) return undefined;
			node.codec = codec;
		}
		if (parser.keyword(TTL)) {
			const ttl = expressionRule(parser);
			if (!ttl) return undefined;
			node.ttl = ttl;
		}
		return node;
	});
}

const GRANULARITY = keyword("GRANULARITY");

export const indexRule: Rule<IndexDeclaration> = rule("index declaration", (parser) => {
	const name = nameRule(parser);
	const expression = name === undefined ? undefined : expressionRule(parser);
	const type = expression && parser.keyword(TYPE) ? callOrNameRule(parser) : undefined;
	if (!type) return undefined;
	const granularity = parser.keyword(GRANULARITY) ? unsignedIntegerRule(parser) : 1n;
	return granularity === undefined ? undefined : { kind: "index", name: name!, expression: expression!, type, granularity };
});

const CHECK = keyword("CHECK");
const ASSUME = keyword("ASSUME");

export const constraintRule: Rule<ConstraintDeclaration> = rule("constraint declaration", (parser) => {
	const name = nameRule(parser);
	if (name === undefined) return undefined;
	const type = parser.keyword(CHECK) ? "check" : parser.keyword(ASSUME) ? "assume" : undefined;
	const expression = type && conditionRule(parser);
	return expression && { kind: "constraint", name, type: type!, expression };
});

const INDEX = keyword("INDEX");
const CONSTRAINT = keyword("CONSTRAINT");
const PRIMARY_KEY = keyword("PRIMARY KEY");
const tableColumn = columnRule({ allowNull: true });

type TableProperty = ColumnDeclaration | IndexDeclaration | ConstraintDeclaration | { kind: "primary_key"; expression: Expression };

const tablePropertyRule: Rule<TableProperty> = rule("table property (column, index, constraint) declaration", (parser) => {
	if (parser.keyword(INDEX)) return indexRule(parser);
	if (parser.keyword(CONSTRAINT)) return constraintRule(parser);
	if (!parser.keyword(PRIMARY_KEY)) return tableColumn(parser);
	const expression = expressionRule(parser);
	return expression && { kind: "primary_key", expression };
});
const tableProperties = list(tablePropertyRule, undefined, false);

/** Columns alone, as in the structure that table functions take. */
export const columnListRule: Rule<ColumnDeclaration[]> = list(tableColumn, undefined, false);

/** What stands in the brackets behind the name of a stream. */
export const columnsDefinitionRule: Rule<ColumnsDefinition> = rule("columns or indices declaration list", (parser) => {
	const properties = tableProperties(parser);
	if (!properties) return undefined;
	const node: ColumnsDefinition = { kind: "columns_definition", columns: [] };
	for (const property of properties) {
		if (property.kind === "column") node.columns.push(property);
		else if (property.kind === "index") (node.indices ??= []).push(property);
		else if (property.kind === "constraint") (node.constraints ??= []).push(property);
		else {
			const { expression } = property;
			if (node.primaryKey || (expression.kind !== "identifier" && expression.kind !== "function")) return undefined;
			node.primaryKey = expression;
		}
	}
	return node;
});

/** The same with the brackets; `null` if there are none. */
export function parseColumnsInBrackets(parser: Parser): ColumnsDefinition | null | undefined {
	if (!parser.token(Token.OpeningRoundBracket)) return null;
	const columns = columnsDefinitionRule(parser);
	return columns && parser.token(Token.ClosingRoundBracket) ? columns : undefined;
}

// Time to live

export const assignmentRule: Rule<Assignment> = rule("column assignment", (parser) => {
	const column = nameRule(parser);
	const expression = column !== undefined && parser.token(Token.Equals) ? expressionRule(parser) : undefined;
	return expression && { kind: "assignment", column: column!, expression };
});
export const assignments = list(assignmentRule);

const TO_DISK = keyword("TO DISK");
const TO_VOLUME = keyword("TO VOLUME");
const GROUP_BY = keyword("GROUP BY");
const RECOMPRESS = keyword("RECOMPRESS");
const DELETE = keyword("DELETE");
const IF_EXISTS = keyword("IF EXISTS");
const SET = keyword("SET");
const WHERE = keyword("WHERE");

export const ttlElementRule: Rule<TtlElement> = rule("element of TTL expression", (parser) => {
	const quiet = (word: typeof SET) => parser.quietKeyword(word);
	const expression = expressionRule(parser);
	if (!expression) return undefined;
	const type = quiet(TO_DISK) ? "disk" : quiet(TO_VOLUME) ? "volume" : undefined;
	if (type) {
		const ifExists = quiet(IF_EXISTS);
		const name = stringRule(parser);
		if (name === undefined) return undefined;
		return { kind: "ttl_element", expression, mode: "move", destination: { type, name, ...(ifExists && { ifExists }) } };
	}
	if (quiet(GROUP_BY)) {
		const groupBy = expressions(parser);
		if (!groupBy) return undefined;
		const node: TtlElement = { kind: "ttl_element", expression, mode: "group_by", groupBy };
		if (quiet(SET)) {
			const set = assignments(parser);
			if (!set) return undefined;
			if (set.length > 0) node.set = set;
		}
		return node;
	}
	if (quiet(RECOMPRESS)) {
		const codec = quiet(CODEC) ? codecRule(parser) : undefined;
		return codec && { kind: "ttl_element", expression, mode: "recompress", codec };
	}
	quiet(DELETE);
	if (!quiet(WHERE)) return { kind: "ttl_element", expression, mode: "delete" };
	const where = expressionRule(parser);
	return where && { kind: "ttl_element", expression, mode: "delete", where };
});
export const ttlListRule: Rule<TtlElement[]> = rule("ttl expression", (parser) => ttlElements(parser));
const ttlElements = list(ttlElementRule, undefined, false);

// Storage

const ENGINE = keyword("ENGINE");
const PARTITION_BY = keyword("PARTITION BY");
const ORDER_BY = keyword("ORDER BY");
const SAMPLE_BY = keyword("SAMPLE BY");
const SETTINGS = keyword("SETTINGS");

/** Reads keys and `TTL` in any order, each of them once; `others` are tried before them. */
export function parseKeys(parser: Parser, node: StorageDefinition, others: Parameters<typeof parseClauses>[1] = []): boolean {
	const key = (name: "partitionBy" | "primaryKey" | "orderBy" | "sampleBy") => (parser: Parser) => {
		const expression = expressionRule(parser);
		if (expression) node[name] = expression;
		return expression !== undefined;
	};
	return parseClauses(parser, [
		...others,
		[PARTITION_BY, key("partitionBy")],
		[PRIMARY_KEY, key("primaryKey")],
		[ORDER_BY, key("orderBy")],
		[SAMPLE_BY, key("sampleBy")],
		[
			TTL,
			() => {
				const ttl = ttlListRule(parser);
				if (ttl) node.ttl = ttl;
				return ttl !== undefined;
			},
		],
	]);
}

const storage = (ofDatabase: boolean): Rule<StorageDefinition> =>
	rule("storage definition", (parser) => {
		const node: StorageDefinition = { kind: "storage" };
		if (parser.keyword(ENGINE)) {
			parser.token(Token.Equals);
			const engine = engineRule(parser);
			if (!engine) return undefined;
			node.engine = engine;
		}
		if (!ofDatabase && !parseKeys(parser, node)) return undefined;
		if (parser.keyword(SETTINGS)) {
			const settings = settingsListRule(parser);
			if (!settings) return undefined;
			node.settings = settings.changes;
		}
		return ofDatabase && !node.engine && !node.settings ? undefined : node;
	});

/** Engine, keys and settings of a stream. All of it can be left out. */
export const storageRule = storage(false);
/** Engine and settings of a database, one of them is needed. */
export const databaseStorageRule = storage(true);

/** Reads a comment at the end of a statement. */
export function parseComment(parser: Parser): string | undefined {
	return parser.keyword(COMMENT) ? stringRule(parser) : undefined;
}

/** Reads names with commas between them. */
export const parseNames = (parser: Parser): string[] | undefined => parseMany(parser, nameRule, undefined, false);
