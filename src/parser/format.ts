import type {
	ColumnsMatcher,
	ColumnsTransformer,
	EmitClause,
	Expression,
	FunctionCall,
	Identifier,
	InterpolateElement,
	OrderByElement,
	QueryOutput,
	QueryParameter,
	SelectQuery,
	SelectUnion,
	SettingChange,
	Statement,
	StorageDefinition,
	TableExpression,
	TablesElement,
	UnionMode,
	WindowBound,
	WindowDefinition,
	WithItem,
} from "./ast.ts";
import { writeStorage } from "./format-create.ts";
import { formatStatement } from "./format-statements.ts";
import { backQuote, backQuoteIfNeeded, formatLiteral, quoteString } from "./quoting.ts";

/** Turns syntax trees back into text, on one line or with the layout that Proton gives to queries. */

export interface FormatOptions {
	/** Break and indent lines. Without it all is on one line. */
	multiline?: boolean;
}

/** What a node has to know of the nodes around it. */
export interface Frame {
	indent: number;
	/** The node is an operand, so an operator needs brackets. */
	needParens?: boolean;
	/** Lists start with a space. */
	spaceBeforeList?: boolean;
	/** For lists on several lines: the first element has a line of its own. */
	listOnNewLine?: boolean;
	/** For lists on several lines: the elements stay on one line nevertheless. */
	elementsOnOneLine?: boolean;
	/** The query or table around the node; aliases are known within it. */
	select?: object;
}

const topFrame: Frame = { indent: 0 };

/** Collects the text. */
export class Printer {
	text = "";
	readonly multiline: boolean;
	quotesAll = false;
	/** Nodes with an alias that were printed so far. */
	readonly #printed = new Map<string, { select: object | undefined; node: Expression }[]>();

	constructor(multiline: boolean) {
		this.multiline = multiline;
	}

	write(text: string): this {
		this.text += text;
		return this;
	}

	/** Goes to the next line, or writes a space if there is just one line. */
	newLine(frame?: Frame): this {
		return this.write(this.multiline ? `\n${frame ? this.indent(frame) : ""}` : " ");
	}

	/** The same without the space. */
	newLineOrNothing(): this {
		return this.multiline ? this.write("\n") : this;
	}

	indent({ indent }: Frame): string {
		return this.multiline ? "  ".repeat(indent) : "";
	}

	/** Writes with quotes around all identifiers, also where they are not needed. */
	quoteAll(run: () => void): void {
		const { quotesAll } = this;
		this.quotesAll = true;
		run();
		this.quotesAll = quotesAll;
	}

	/** Tells if an equal node with the same alias was printed in the same query; notes the node if not. */
	wasPrinted(node: Expression, select: object | undefined): boolean {
		let known = this.#printed.get(node.alias!);
		if (!known) this.#printed.set(node.alias!, (known = []));
		if (known.some((other) => other.select === select && isSameTree(other.node, node))) return true;
		known.push({ select, node });
		return false;
	}
}

/** What does not count when two nodes are compared. */
const notCompared = new Set([
	"alias",
	"preferAlias",
	"codeName",
	"coveredName",
	"columnName",
	"membership",
	"compoundName",
	"afterWindow",
	"table",
	"legacyTupleName",
]);

function isSameTree(a: unknown, b: unknown): boolean {
	if (a === b) return true;
	if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return Number.isNaN(a) && Number.isNaN(b);
	if (Array.isArray(a)) return Array.isArray(b) && a.length === b.length && a.every((item, i) => isSameTree(item, b[i]));
	const keysOf = (node: object) => Object.entries(node).filter(([key, value]) => value !== undefined && !notCompared.has(key));
	const entries = keysOf(a);
	return entries.length === keysOf(b).length && entries.every(([key, value]) => isSameTree(value, (b as Record<string, unknown>)[key]));
}

// Lists

type Write<T> = (out: Printer, node: T, frame: Frame) => void;

/** Writes elements with commas between them on one line. */
export function writeList<T>(out: Printer, items: readonly T[], frame: Frame, write: Write<T>): void {
	if (frame.spaceBeforeList) out.write(" ");
	items.forEach((item, i) => {
		if (i > 0) out.write(", ");
		write(out, item, frame);
	});
}

/** Writes elements on a line of their own, or on one line each. */
export function writeLines<T>(out: Printer, items: readonly T[], frame: Frame, write: Write<T>): void {
	(out.multiline ? writeLinesAlways : writeList)(out, items, frame, write);
}

/** Writes elements on lines of their own even where all the rest is on one line. */
export function writeLinesAlways<T>(out: Printer, items: readonly T[], frame: Frame, write: Write<T>): void {
	const inner: Frame = { ...frame, indent: frame.indent + 1 };
	const newLine = `\n${"  ".repeat(inner.indent)}`;
	if (frame.listOnNewLine) out.write(newLine);
	else if (frame.spaceBeforeList) out.write(" ");
	const separator = (items.length > 1 || frame.listOnNewLine) && !frame.elementsOnOneLine ? newLine : " ";
	inner.listOnNewLine = false;
	items.forEach((item, i) => {
		if (i > 0) out.write(",").write(separator);
		write(out, item, inner);
	});
}

// Expressions

const prefixOperators: Readonly<Record<string, string>> = { negate: "-", not: "NOT " };
const postfixOperators: Readonly<Record<string, string>> = { is_null: " IS NULL", is_not_null: " IS NOT NULL" };
const infixOperators: Readonly<Record<string, string>> = {
	multiply: " * ",
	divide: " / ",
	modulo: " % ",
	plus: " + ",
	minus: " - ",
	not_equals: " != ",
	less_or_equals: " <= ",
	greater_or_equals: " >= ",
	less: " < ",
	greater: " > ",
	equals: " = ",
	like: " LIKE ",
	ilike: " ILIKE ",
	not_like: " NOT LIKE ",
	not_ilike: " NOT ILIKE ",
	in: " IN ",
	not_in: " NOT IN ",
	global_in: " GLOBAL IN ",
	global_not_in: " GLOBAL NOT IN ",
};
const chainOperators: Readonly<Record<string, string>> = { and: " AND ", or: " OR " };

const lookUp = (table: Readonly<Record<string, string>>, name: string): string | undefined =>
	Object.hasOwn(table, name) ? table[name] : undefined;

const isCollection = (node: Expression): boolean => node.kind === "literal" && (node.value.type === "tuple" || node.value.type === "array");

function writePrefixOperator(out: Printer, name: string, sign: string, operand: Expression, frame: Frame): void {
	const isLiteral = operand.kind === "literal";
	const isTuple = isLiteral && operand.value.type === "tuple";
	// Without the inner brackets -(-1) would become a comment.
	const inner = name === "negate" && ((isLiteral && !isTuple) || (operand.kind === "function" && operand.name === "negate"));
	const outer = !isLiteral && frame.needParens && !inner;
	if (outer) out.write("(");
	out.write(sign);
	if (inner) out.write("(");
	writeExpression(out, operand, { ...frame, needParens: !inner });
	if (inner) out.write(")");
	if (outer) out.write(")");
}

/** Writes a call as an operator if it is one. */
function writeOperator(out: Printer, node: FunctionCall, frame: Frame): boolean {
	const { name, args } = node;
	const [first, second] = args;
	const operand: Frame = { ...frame, needParens: true };
	const free: Frame = { ...frame, needParens: false };
	const inBrackets = (write: () => void): true => {
		if (frame.needParens) out.write("(");
		write();
		if (frame.needParens) out.write(")");
		return true;
	};
	if (args.length === 1) {
		const lower = name.toLowerCase();
		const prefix = lookUp(prefixOperators, lower);
		if (prefix !== undefined) {
			writePrefixOperator(out, name, prefix, first!, frame);
			return true;
		}
		const postfix = lookUp(postfixOperators, lower);
		if (postfix !== undefined) {
			return inBrackets(() => {
				writeExpression(out, first!, operand);
				out.write(postfix);
			});
		}
	}
	if (args.length === 2) {
		const infix = lookUp(infixOperators, name);
		if (infix !== undefined) {
			return inBrackets(() => {
				writeExpression(out, first!, operand);
				out.write(infix);
				const needsSet = infix.endsWith("IN ") && second!.kind !== "function" && second!.kind !== "subquery" && !isCollection(second!);
				if (needsSet) out.write("(");
				writeExpression(out, second!, needsSet ? free : operand);
				if (needsSet) out.write(")");
			});
		}
		if (name === "array_element") {
			return inBrackets(() => {
				writeExpression(out, first!, operand);
				out.write("[");
				writeExpression(out, second!, free);
				out.write("]");
			});
		}
		if (name === "tuple_element" && (first!.kind !== "literal" || isCollection(first!)) && isIndex(second!)) {
			return inBrackets(() => {
				writeExpression(out, first!, operand);
				out.write(".");
				writeExpression(out, second!, free);
			});
		}
		if (name === "lambda") {
			return inBrackets(() => {
				const isTuple = first!.kind === "function" && first!.name === "tuple_cast";
				if (isTuple && first.args.length === 0) out.write("()");
				else writeExpression(out, isTuple && first.args.length === 1 ? first.args[0]! : first!, operand);
				out.write(" -> ");
				writeExpression(out, second!, operand);
			});
		}
	}
	const chain = args.length >= 2 ? lookUp(chainOperators, name) : undefined;
	if (chain !== undefined) {
		return inBrackets(() =>
			args.forEach((arg, i) => {
				if (i > 0) out.write(chain);
				writeExpression(out, arg, operand);
			}),
		);
	}
	if (name === "array_cast" || (name === "tuple_cast" && args.length >= 2)) {
		out.write(name === "array_cast" ? "[" : "(");
		writeList(out, args, free, writeExpression);
		out.write(name === "array_cast" ? "]" : ")");
		return true;
	}
	return false;
}

/** Tells if a node can stand behind the dot of `tuple.1`. */
function isIndex(node: Expression): boolean {
	if (node.kind !== "literal" || (node.value.type !== "uint64" && node.value.type !== "int64")) return false;
	// Taken as a signed number.
	return BigInt.asIntN(64, node.value.value) >= 0n;
}

function writeWindow(out: Printer, { windowName, window }: FunctionCall, frame: Frame): void {
	if (windowName !== undefined) out.write(` OVER ${backQuoteIfNeeded(windowName)}`);
	else if (window) {
		out.write(" OVER (");
		writeWindowDefinition(out, window, frame);
		out.write(")");
	}
}

function writeCall(out: Printer, node: FunctionCall, outer: Frame): void {
	const frame: Frame = { ...outer, spaceBeforeList: false };
	const { args, parameters } = node;
	const [first] = args;
	if (args.length === 1 && first!.kind === "union") {
		out.write(`${node.name}(`).newLineOrNothing();
		writeUnion(out, first!, { ...frame, needParens: false, indent: frame.indent + 1 });
		out.newLineOrNothing().write(`${out.indent(frame)})`);
		return;
	}
	if (node.codeName) {
		out.write(node.codeName);
		return;
	}
	if (parameters || !writeOperator(out, node, frame)) {
		const inner: Frame = { ...frame, needParens: false };
		out.write(node.coveredName ?? node.name);
		if (parameters) {
			out.write("(");
			writeList(out, parameters, inner, writeExpression);
			out.write(")");
		}
		if (args.length > 0 || !node.noBrackets) {
			out.write("(");
			writeList(out, args, inner, writeExpression);
			out.write(")");
		}
	}
	writeWindow(out, node, frame);
}

/** Text of a name whose parts can be parameters. */
export function formatName(parts: readonly string[], parameters?: Readonly<Record<number, QueryParameter>>): string {
	return parts.map((part, i) => (parameters?.[i] ? formatParameter(parameters[i]) : backQuoteIfNeeded(part))).join(".");
}

const formatParameter = ({ name, type }: QueryParameter): string => `{${backQuoteIfNeeded(name)}:${type}}`;

function formatIdentifier({ parts, parameters, table }: Identifier, quotesAll: boolean): string {
	if (quotesAll && !parameters) return parts.map(backQuote).join(".");
	const name = formatName(parts, parameters);
	return table !== undefined && parts.length === 1 ? `${backQuoteIfNeeded(table)}.${name}` : name;
}

function writeColumns(out: Printer, node: ColumnsMatcher, frame: Frame): void {
	if (node.expression) {
		if (node.list) out.write("COLUMNS(");
		writeExpression(out, node.expression, frame);
		out.write(".");
	} else if (node.qualifier) out.write(`${formatName(node.qualifier, node.qualifierParameters)}.`);
	out.write("COLUMNS(");
	if (node.list) writeList(out, node.list, { ...frame, spaceBeforeList: false }, writeExpression);
	else out.write(quoteString(node.pattern!));
	out.write(")");
}

/** Writes one element, or several in brackets. */
function writeOneOrMany<T>(out: Printer, items: readonly T[], write: (item: T) => void): void {
	if (items.length > 1) out.write("(");
	items.forEach((item, i) => {
		if (i > 0) out.write(", ");
		write(item);
	});
	if (items.length > 1) out.write(")");
}

function writeTransformer(out: Printer, node: ColumnsTransformer, frame: Frame): void {
	out.write(" ");
	if (node.kind === "except") {
		out.write(`EXCEPT ${node.strict ? "STRICT " : ""}`);
		if (node.pattern !== undefined) out.write(quoteString(node.pattern));
		else {
			writeOneOrMany(out, node.names!, (name) => {
				const parameter = node.parameters?.[node.names!.indexOf(name)];
				out.write(parameter ? formatParameter(parameter) : backQuoteIfNeeded(name));
			});
		}
		return;
	}
	if (node.kind === "replace") {
		out.write(`REPLACE ${node.strict ? "STRICT " : ""}`);
		writeOneOrMany(out, node.replacements, ({ name, expression }) => {
			writeExpression(out, expression, frame);
			out.write(` AS ${backQuoteIfNeeded(name)}`);
		});
		return;
	}
	out.write("APPLY ");
	if (node.prefix) out.write("(");
	if (node.kind === "apply_lambda") {
		out.write(`${frame.needParens ? "(" : ""}${backQuoteIfNeeded(node.parameter)} -> `);
		writeExpression(out, node.body, { ...frame, spaceBeforeList: false, needParens: true });
		if (frame.needParens) out.write(")");
	} else {
		out.write(node.functionName);
		if (node.parameters) {
			out.write("(");
			writeList(out, node.parameters, { ...frame, spaceBeforeList: false }, writeExpression);
			out.write(")");
		}
	}
	if (node.prefix) out.write(`, '${node.prefix}')`);
}

function writeWithoutAlias(out: Printer, node: Expression, frame: Frame): void {
	switch (node.kind) {
		case "identifier":
			out.write(formatIdentifier(node, out.quotesAll));
			break;
		case "literal":
			out.write(formatLiteral(node.value));
			break;
		case "function":
			writeCall(out, node, frame);
			break;
		case "parameter":
			out.write(formatParameter(node));
			break;
		case "subquery":
			if (node.cteName !== undefined) {
				out.write(backQuoteIfNeeded(node.cteName));
				break;
			}
			out.write("(").newLineOrNothing();
			writeUnion(out, node.query, { ...frame, needParens: false, indent: frame.indent + 1 });
			out.newLineOrNothing().write(`${out.indent(frame)})`);
			break;
		case "asterisk":
			if (node.expression) {
				writeExpression(out, node.expression, frame);
				out.write(".");
			}
			out.write("*");
			break;
		case "qualified_asterisk":
			out.write(`${formatName(node.qualifier, node.qualifierParameters)}.*`);
			break;
		case "columns":
			writeColumns(out, node, frame);
			break;
		case "settings":
			out.write(`SETTINGS ${formatSettings(node.changes)}`);
			break;
		case "session_range":
			out.write(node.includeStart ? "[" : "(");
			out.write(`${format(node.start, out.multiline)}, ${format(node.end, out.multiline)}`);
			out.write(node.includeEnd ? "]" : ")");
			break;
		default:
			writeStatement(out, node, frame);
	}
	if ("transformers" in node) for (const transformer of node.transformers ?? []) writeTransformer(out, transformer, frame);
}

export function writeExpression(out: Printer, node: Expression, frame: Frame): void {
	const { alias } = node;
	if (!alias) {
		writeWithoutAlias(out, node, frame);
		return;
	}
	// Aliases are put in place of names many times; it is enough to print the expression once.
	if (out.wasPrinted(node, frame.select)) {
		out.write(backQuoteIfNeeded(alias));
		return;
	}
	if (frame.needParens) out.write("(");
	writeWithoutAlias(out, node, frame);
	out.write(` AS ${backQuoteIfNeeded(alias)}`);
	if (frame.needParens) out.write(")");
}

// Parts of queries

function writeBound(out: Printer, bound: WindowBound, unbounded: string, frame: Frame): void {
	if (bound.type === "current") out.write("CURRENT ROW");
	else if (bound.type === "unbounded") out.write(unbounded);
	else {
		writeExpression(out, bound.offset!, frame);
		out.write(bound.preceding ? " PRECEDING" : " FOLLOWING");
	}
}

export function writeWindowDefinition(out: Printer, node: WindowDefinition, outer: Frame): void {
	const frame: Frame = { ...outer, spaceBeforeList: false };
	const { length } = out.text;
	const next = () => out.write(out.text.length > length ? " " : "");
	if (node.parentName !== undefined) out.write(backQuoteIfNeeded(node.parentName));
	if (node.partitionBy) {
		next().write("PARTITION BY ");
		writeList(out, node.partitionBy, frame, writeExpression);
	}
	if (node.orderBy) {
		next().write("ORDER BY ");
		writeList(out, node.orderBy, frame, writeOrderBy);
	}
	if (node.frame) {
		next().write(`${node.frame.type.toUpperCase()} BETWEEN `);
		writeBound(out, node.frame.begin, "UNBOUNDED PRECEDING", frame);
		out.write(" AND ");
		writeBound(out, node.frame.end, "UNBOUNDED FOLLOWING", frame);
	}
}

function writeOrderBy(out: Printer, node: OrderByElement, frame: Frame): void {
	writeExpression(out, node.expression, frame);
	out.write(node.descending ? " DESC" : " ASC");
	if (node.nullsExplicit) out.write(` NULLS ${node.nullsLast !== node.descending ? "LAST" : "FIRST"}`);
	if (node.collation !== undefined) out.write(` COLLATE ${quoteString(node.collation)}`);
	if (!node.withFill) return;
	out.write(" WITH FILL");
	for (const part of ["from", "to", "step", "staleness"] as const) {
		const value = node.withFill[part];
		if (!value) continue;
		out.write(` ${part.toUpperCase()} `);
		writeExpression(out, value, frame);
	}
}

function writeInterpolate(out: Printer, { column, expression }: InterpolateElement, frame: Frame): void {
	out.write(`${column} AS `);
	writeExpression(out, expression, frame);
}

function writeWithItem(out: Printer, node: WithItem, frame: Frame): void {
	if (node.kind === "with_expression") writeExpression(out, node.expression, frame);
	else {
		out.write(`${backQuoteIfNeeded(node.name)} AS`).newLine(frame);
		writeWithoutAlias(out, node.query, frame);
	}
}

const formatRatio = ({ numerator, denominator }: NonNullable<TableExpression["sample"]>): string =>
	denominator === 1n ? String(numerator) : `${numerator} / ${denominator}`;

export function writeTable(out: Printer, node: TableExpression, outer: Frame): void {
	const frame: Frame = { ...outer, select: node };
	const source = node.table ?? node.func ?? node.subquery!;
	const alias = node.alias ?? source.alias;
	if (frame.needParens && alias) out.write("(");
	writeWithoutAlias(out, source, frame);
	if (alias) out.write(` AS ${backQuoteIfNeeded(alias)}${frame.needParens ? ")" : ""}`);
	if (node.final) out.newLine(frame).write("FINAL");
	if (node.sample) {
		out.newLine(frame).write(`SAMPLE ${formatRatio(node.sample)}`);
		if (node.sampleOffset) out.write(` OFFSET ${formatRatio(node.sampleOffset)}`);
	}
}

const joinNames = { inner: "INNER JOIN", left: "LEFT JOIN", right: "RIGHT JOIN", full: "FULL OUTER JOIN", cross: "CROSS JOIN", comma: "," };

function writeTablesElement(out: Printer, node: TablesElement, frame: Frame): void {
	const outside: Frame = { ...frame, indent: Math.max(frame.indent - 1, 0) };
	if (node.kind === "array_join") {
		out.newLine(outside).write(`${node.left ? "LEFT " : ""}ARRAY JOIN`);
		writeLines(out, node.expressions, { ...outside, spaceBeforeList: true, listOnNewLine: false }, writeExpression);
		return;
	}
	const { join } = node;
	if (join) {
		if (join.type !== "comma") out.newLine(outside);
		if (join.locality === "global") out.write("GLOBAL ");
		const hasStrictness = join.strictness !== "unspecified" && join.type !== "cross" && join.type !== "comma";
		if (hasStrictness) out.write(`${join.strictness === "right_any" ? "ANY" : join.strictness.toUpperCase()} `);
		out.write(`${joinNames[join.type]} `);
	}
	writeTable(out, node.table, frame);
	const inner: Frame = { ...frame, needParens: false, spaceBeforeList: false };
	if (join?.using) {
		out.write(" USING (");
		writeList(out, join.using, inner, writeExpression);
		out.write(")");
	} else if (join?.on) {
		out.write(" ON ");
		writeExpression(out, join.on, inner);
	}
}

function formatEmit(node: EmitClause, multiline: boolean): string {
	const words: string[] = [];
	const interval = (words: string, value: Expression | undefined): string[] => (value ? [words, format(value, multiline)] : []);
	const delays = () => [...interval("WITH DELAY", node.delay), ...interval("AND TIMEOUT", node.timeout)];
	if (node.mode) words.push(node.mode.toUpperCase());
	if (node.last) {
		words.push(...interval("LAST", node.last));
		if (node.onProcessingTime) words.push("ON PROCTIME");
	} else if (node.session) {
		const { timeColumn, startColumn, endColumn, maxSpan, onlyMaxSpan } = node.session;
		words.push("AFTER SESSION CLOSE");
		if (timeColumn) {
			const text = (column: Expression) => format(column, multiline);
			const range = startColumn || endColumn;
			const bounds = [startColumn ? text(startColumn) : "true", endColumn ? text(endColumn) : "false"];
			words.push("IDENTIFIED BY", range ? `(${[text(timeColumn), ...bounds].join(", ")})` : text(timeColumn));
		}
		words.push(...interval(onlyMaxSpan ? "WITH ONLY MAXSPAN" : "WITH MAXSPAN", maxSpan), ...interval("AND TIMEOUT", node.timeout));
	} else if (node.afterWindowClose) words.push("AFTER WINDOW CLOSE", ...delays());
	else if (node.periodic) words.push(...interval("PERIODIC", node.periodic), ...(node.repeat ? ["REPEAT"] : []), ...delays());
	else if (node.onUpdate) words.push("ON UPDATE", ...interval("WITH BATCH", node.batch), ...delays());
	else if (node.perEvent) words.push("PER EVENT", ...delays());
	else if (node.timeout) words.push(...interval("TIMEOUT", node.timeout));
	else words.push(...delays());
	return words.join(" ");
}

/** Text of the name of a setting: quoted unless all its parts are plain words. */
export function formatSettingName(name: string): string {
	return /^[a-zA-Z_]\w*(?:\.[a-zA-Z_]\w*)*$/.test(name) ? name : backQuote(name);
}

export function formatSetting({ name, value, functionValue }: SettingChange): string {
	return `${formatSettingName(name)} = ${functionValue ? formatOneLine(functionValue) : formatLiteral(value)}`;
}

/** Text of settings; those that are set back to their default come last. */
export function formatSettings(changes: readonly SettingChange[], parameters: readonly { name: string; value: string }[] = []): string {
	return [
		...changes.filter((change) => !change.isDefault).map(formatSetting),
		...changes.filter((change) => change.isDefault).map((change) => `${formatSettingName(change.name)} = DEFAULT`),
		...parameters.map(({ name, value }) => `${formatSettingName(`param_${name}`)} = ${value}`),
	].join(", ");
}

function writeGroupBy(out: Printer, node: SelectQuery, frame: Frame): void {
	const modifier = (text: string) => out.newLine(frame).write(`${out.multiline ? "    " : ""}${text}`);
	if (node.groupBy || node.groupingSets) out.newLine(frame).write("GROUP BY");
	if (node.groupBy) writeLines(out, node.groupBy, frame, writeExpression);
	if (node.withRollup) modifier("WITH ROLLUP");
	if (node.withCube) modifier("WITH CUBE");
	if (node.groupingSets) {
		modifier("GROUPING SETS (");
		const inner: Frame = { ...frame, spaceBeforeList: false, listOnNewLine: false, indent: frame.indent + 1 };
		writeLines(out, node.groupingSets, inner, (_, set, frame) => {
			out.write("(");
			writeList(out, set, frame, writeExpression);
			out.write(")");
		});
		out.write(")");
	}
	if (node.withTotals) modifier("WITH TOTALS");
}

function writeLimits(out: Printer, node: SelectQuery, frame: Frame): void {
	const write = (value: Expression | undefined, end = "") => {
		if (!value) return;
		writeExpression(out, value, frame);
		out.write(end);
	};
	if (node.limitBy) {
		out.newLine(frame).write("LIMIT ");
		write(node.limitBy.offset, ", ");
		write(node.limitBy.limit, " BY");
		writeLines(out, node.limitBy.by, frame, writeExpression);
	}
	if (node.limit) {
		out.newLine(frame).write("LIMIT ");
		write(node.offset, ", ");
		write(node.limit);
		if (node.limitWithTies) out.newLine(frame).write(" WITH TIES");
	} else if (node.offset) {
		out.newLine(frame).write("OFFSET ");
		write(node.offset);
	}
}

export function writeSelect(out: Printer, node: SelectQuery, outer: Frame): void {
	const frame: Frame = {
		...outer,
		select: node,
		needParens: false,
		spaceBeforeList: true,
		listOnNewLine: true,
		elementsOnOneLine: true,
	};
	const inner: Frame = { ...frame, indent: frame.indent + 1 };
	const clause = (name: string, value: Expression | undefined) => {
		if (!value) return;
		out.newLine(frame).write(name).newLine(inner);
		writeExpression(out, value, inner);
	};
	const columns = (name: string, list: readonly Expression[] | undefined) => {
		if (!list) return;
		out.newLine(frame).write(name);
		writeLines(out, list, frame, writeExpression);
	};
	out.write(out.indent(frame));
	if (node.with) {
		out.write("WITH");
		writeList(out, node.with, inner, writeWithItem);
		out.newLine(frame);
	}
	out.write(node.distinct ? "SELECT DISTINCT" : "SELECT");
	writeLines(out, node.select, frame, writeExpression);
	if (node.from) {
		out.newLine(frame).write("FROM").newLine(inner);
		for (const element of node.from) writeTablesElement(out, element, inner);
	}
	clause("PREWHERE", node.prewhere);
	clause("WHERE", node.where);
	columns("PARTITION BY", node.partitionBy);
	columns("SHUFFLE BY", node.shuffleBy);
	writeGroupBy(out, node, frame);
	clause("HAVING", node.having);
	if (node.windows) {
		out.newLine(frame).write("WINDOW");
		writeLinesAlways(out, node.windows, frame, (_, { name, definition }, frame) => {
			out.write(`${backQuoteIfNeeded(name)} AS (`);
			writeWindowDefinition(out, definition, frame);
			out.write(")");
		});
	}
	if (node.orderBy) {
		out.newLine(frame).write("ORDER BY");
		writeLines(out, node.orderBy, frame, writeOrderBy);
		if (node.interpolate) {
			out.newLine(frame).write("INTERPOLATE");
			if (node.interpolate.length > 0) {
				out.write(" (");
				writeList(out, node.interpolate, frame, writeInterpolate);
				out.write(" )");
			}
		}
	}
	writeLimits(out, node, frame);
	if (node.emit) out.newLine(frame).write(`EMIT ${formatEmit(node.emit, out.multiline)}`);
	if (node.settings) out.newLine(frame).write("SETTINGS").newLine(inner).write(formatSettings(node.settings));
}

const modeNames: Partial<Record<UnionMode, string>> = {
	all: "UNION ALL",
	distinct: "UNION DISTINCT",
	intersect: "INTERSECT",
	except: "EXCEPT",
};

/** Writes queries and what stands between them. */
export function writeUnion(out: Printer, node: SelectUnion, frame: Frame): void {
	node.queries.forEach((query, i) => {
		if (i > 0) out.newLine(frame).write(modeNames[node.modes[i - 1]!] ?? "UNION");
		if (query.kind === "select" || query.separated || node.separated) {
			if (i > 0) out.newLine();
			if (query.kind === "select") writeSelect(out, query, frame);
			else writeUnion(out, query, frame);
			return;
		}
		out.newLine(frame);
		const [only] = query.queries;
		if (query.queries.length > 1) writeWithoutAlias(out, { kind: "subquery", query }, frame);
		else if (only!.kind === "select") writeSelect(out, only, frame);
		else writeUnion(out, only!, frame);
	});
	writeOutput(out, node.output, frame);
}

/** `INTO OUTFILE`, `FORMAT` and `SETTINGS` behind a query. */
export function writeOutput(out: Printer, output: QueryOutput | undefined, frame: Frame): void {
	if (output?.outfile !== undefined) out.newLine(frame).write(`INTO OUTFILE ${quoteString(output.outfile)}`);
	if (output?.format !== undefined) out.newLine(frame).write(`FORMAT ${backQuoteIfNeeded(output.format)}`);
	if (output?.settings) out.newLine(frame).write(`SETTINGS ${formatSettings(output.settings)}`);
}

export function writeStatement(out: Printer, node: Statement, frame: Frame): void {
	if (node.kind === "union") writeUnion(out, node, frame);
	else formatStatement(out, node, frame);
}

// Entry points

/** Anything that can be printed on its own. */
export type PrintableNode = Statement | Expression | SelectQuery | OrderByElement | WindowDefinition | TableExpression | StorageDefinition;

function format(node: PrintableNode, multiline: boolean): string {
	const out = new Printer(multiline);
	if (node.kind === "select") writeSelect(out, node, topFrame);
	else if (node.kind === "order_by_element") writeOrderBy(out, node, topFrame);
	else if (node.kind === "window_definition") writeWindowDefinition(out, node, topFrame);
	else if (node.kind === "table_expression") writeTable(out, node, topFrame);
	else if (node.kind === "storage") writeStorage(out, node, topFrame);
	else writeExpression(out, node as Expression, topFrame);
	return out.text;
}

/** Text of a syntax tree. The data of `INSERT` are not in it. */
export function formatNode(node: PrintableNode, options: FormatOptions = {}): string {
	return format(node, options.multiline ?? false);
}

/** Text of expressions that belong together: what has an alias is only written out once. */
export function formatExpressions(list: readonly Expression[]): string {
	const out = new Printer(true);
	for (const [i, node] of list.entries()) {
		if (i > 0) out.write(", ");
		writeExpression(out, node, topFrame);
	}
	return out.text;
}

export function formatOneLine(node: PrintableNode): string {
	return format(node, false);
}
