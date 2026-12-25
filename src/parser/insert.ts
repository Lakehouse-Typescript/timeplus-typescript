import type { Expression, InsertQuery, SelectUnion, SettingChange } from "./ast.ts";
import {
	aliasedExpression,
	asteriskRule,
	columnsRule,
	compoundNameRule,
	nameOrParameterRule,
	parseTableTarget,
	qualifiedAsteriskRule,
} from "./identifiers.ts";
import { Token } from "./lexer.ts";
import { stringRule } from "./literals.ts";
import { keyword, list, type Parser, type Rule, rule } from "./parser.ts";
import { selectUnionRule } from "./select.ts";
import { settingsListRule } from "./settings.ts";
import { callRule } from "./simple-expressions.ts";
import { syntaxError } from "./syntax-error.ts";
import { watchRule } from "./manage.ts";

const INSERT_INTO = keyword("INSERT INTO");
const TABLE = keyword("TABLE");
const FUNCTION = keyword("FUNCTION");
const PARTITION_BY = keyword("PARTITION BY");
const FROM_INFILE = keyword("FROM INFILE");
const COMPRESSION = keyword("COMPRESSION");
const SETTINGS = keyword("SETTINGS");
const VALUES = keyword("VALUES");
const FORMAT = keyword("FORMAT");
const SELECT = keyword("SELECT");
const WITH = keyword("WITH");
const WATCH = keyword("WATCH");

const columnRule: Rule<Expression> = rule<Expression>(
	"insert element",
	(parser) => columnsRule(parser) ?? qualifiedAsteriskRule(parser) ?? asteriskRule(parser) ?? compoundNameRule(parser),
);
const columnList = list(columnRule, undefined, false);

/** Reads `database.table` or `FUNCTION f(…) PARTITION BY …`. */
function parseTarget(parser: Parser, node: InsertQuery): boolean {
	parser.keyword(TABLE);
	if (parser.keyword(FUNCTION)) {
		const tableFunction = callRule(parser);
		if (!tableFunction) return false;
		node.tableFunction = tableFunction;
		if (!parser.keyword(PARTITION_BY)) return true;
		const partitionBy = aliasedExpression(parser);
		if (partitionBy) node.partitionBy = partitionBy;
		return partitionBy !== undefined;
	}
	const target = parseTableTarget(parser);
	Object.assign(node, target);
	return target !== undefined;
}

/** Reads `FROM INFILE '…' COMPRESSION '…'`. */
function parseInfile(parser: Parser, node: InsertQuery): boolean {
	const infile = stringRule(parser);
	if (infile === undefined) return false;
	node.infile = infile;
	if (!parser.keyword(COMPRESSION)) return true;
	const compression = stringRule(parser);
	if (compression !== undefined) node.compression = compression;
	return compression !== undefined;
}

/** Reads the name behind `FORMAT`. */
function parseFormatName(parser: Parser, node: InsertQuery): "format" | undefined {
	const format = nameOrParameterRule(parser)?.parts[0];
	if (format === undefined) return undefined;
	node.format = format;
	return "format";
}

/** Reads `VALUES`, `FORMAT …`, or the query that gives the data; tells what the data follow, `undefined` if the text is wrong. */
function parseSource(parser: Parser, node: InsertQuery): "values" | "format" | "none" | undefined {
	const start = parser.pos;
	const fromFile = node.infile !== undefined;
	if (!fromFile && parser.keyword(VALUES)) {
		if (parser.token(Token.Semicolon)) parser.pos--;
		else node.dataStart = parser.begin;
		node.format = "Values";
		return "values";
	}
	if (parser.keyword(FORMAT)) return parseFormatName(parser, node);
	if (parser.keyword(SELECT) || parser.keyword(WITH)) {
		parser.pos = start;
		const select = selectUnionRule(parser);
		if (select) node.select = select;
		return parser.keyword(FORMAT) ? parseFormatName(parser, node) : "none";
	}
	if (fromFile) return "none";
	if (!parser.keyword(WATCH)) return undefined;
	parser.pos = start;
	const watch = watchRule(parser);
	if (watch) node.watch = watch;
	return "none";
}

/** Finds where the data behind `FORMAT name` start: on the next line, or behind the space on the same one. */
function findData({ sql }: Parser, at: number): number {
	if (sql[at] === ";") {
		throw syntaxError(
			"You have excessive ';' symbol before data for INSERT.\nExample:\n\nINSERT INTO t (x, y) FORMAT TabSeparated\n;\tHello\n2\tWorld\n\n" +
				"Note that there is no ';' just after format name, you need to put at least one whitespace symbol before the data.",
		);
	}
	const space = /[ \t\f]*\r?\n?/y;
	space.lastIndex = at;
	return at + space.exec(sql)![0].length;
}

/** The settings of the queries that give the data also count for the insertion, unless it has others. */
function addSelectSettings(node: InsertQuery, select: SelectUnion): void {
	for (const query of select.queries) {
		if (query.kind === "union") addSelectSettings(node, query);
		else if (query.settings) {
			const known: SettingChange[] = node.settings ?? [];
			node.settings = [...known, ...query.settings.filter(({ name }) => !known.some((other) => other.name === name))];
		}
	}
}

export const insertRule: Rule<InsertQuery> = rule("INSERT query", (parser) => {
	const node: InsertQuery = { kind: "insert" };
	if (!parser.keyword(INSERT_INTO) || !parseTarget(parser, node)) return undefined;
	if (parser.token(Token.OpeningRoundBracket)) {
		const columns = columnList(parser);
		if (!columns || !parser.token(Token.ClosingRoundBracket)) return undefined;
		node.columns = columns;
	}
	if (parser.keyword(FROM_INFILE) && !parseInfile(parser, node)) return undefined;
	if (parser.keyword(SETTINGS)) {
		const settings = settingsListRule(parser);
		if (!settings) return undefined;
		node.settings = settings.changes;
	}
	const source = parseSource(parser, node);
	if (!source) return undefined;
	if (parser.options.allowSettingsAfterFormat && parser.keyword(SETTINGS)) {
		if (node.settings) {
			throw syntaxError(
				"You have SETTINGS before and after FORMAT, this is not allowed. " +
					"Consider switching to SETTINGS before FORMAT and disable allow_settings_after_format_in_insert.",
			);
		}
		const settings = settingsListRule(parser);
		if (!settings) return undefined;
		node.settings = settings.changes;
		if (node.dataStart !== undefined) node.dataStart = parser.begin;
	}
	if (node.select) addSelectSettings(node, node.select);
	if (source === "format" && node.infile === undefined) node.dataStart = findData(parser, parser.tokenAt(parser.pos - 1).end);
	if (node.dataStart === parser.sql.length) delete node.dataStart;
	return node;
});
