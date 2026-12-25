import type { ExplainQuery, InsertQuery, SelectUnion, Statement, WatchQuery } from "./ast.ts";
import { type Frame, formatSettings, type Printer, writeExpression, writeList, writeOutput, writeStatement, writeUnion } from "./format.ts";
import { backQuoteIfNeeded, formatLiteral } from "./quoting.ts";

/** Printing of all statements other than `SELECT`. */

type Writers = { [K in Statement["kind"]]?: (out: Printer, node: Extract<Statement, { kind: K }>, frame: Frame) => void };

const nameOf = ({ database, table }: { database?: string; table?: string }): string =>
	[database, table]
		.filter((part) => part !== undefined)
		.map(backQuoteIfNeeded)
		.join(".");

const explainNames: Readonly<Record<ExplainQuery["type"], string>> = {
	ast: "EXPLAIN AST",
	syntax: "EXPLAIN SYNTAX",
	plan: "EXPLAIN",
	pipeline: "EXPLAIN PIPELINE",
	estimate: "EXPLAIN ESTIMATE",
	table_override: "EXPLAIN TABLE OVERRIDE",
	current_transaction: "EXPLAIN CURRENT TRANSACTION",
};

function writeInsert(out: Printer, node: InsertQuery, outer: Frame): void {
	const frame: Frame = { ...outer, needParens: false };
	out.write("INSERT INTO ");
	if (node.tableFunction) {
		out.write("FUNCTION ");
		writeExpression(out, node.tableFunction, frame);
		if (node.partitionBy) {
			out.write(" PARTITION BY ");
			writeExpression(out, node.partitionBy, frame);
		}
	} else out.write(nameOf(node));
	if (node.columns) {
		out.write(" (");
		writeList(out, node.columns, frame, writeExpression);
		out.write(")");
	}
	if (node.infile !== undefined) {
		out.write(` FROM INFILE ${node.infile}`);
		if (node.compression !== undefined) out.write(` COMPRESSION ${node.compression}`);
	}
	if (node.settings) out.newLine().write(`SETTINGS ${formatSettings(node.settings)}`);
	const next = () => (node.settings ? out.newLine() : out.write(" "));
	if (node.select) {
		next();
		writeUnion(out, node.select, frame);
	} else if (node.watch) {
		next();
		writeWatch(out, node.watch, frame);
	} else if (node.format !== undefined) next().write(`FORMAT ${node.format}`);
	else if (node.infile === undefined) next().write("VALUES");
}

function writeWatch(out: Printer, node: WatchQuery, frame: Frame): void {
	out.write(`WATCH ${nameOf(node)}`);
	if (node.events) out.write(" EVENTS");
	if (node.limit?.kind === "literal") out.write(` LIMIT ${formatLiteral(node.limit.value)}`);
	writeOutput(out, node.output, frame);
}

const writers: Writers = {
	insert: writeInsert,
	watch: writeWatch,
	set: (out, node) => out.write(`SET ${formatSettings(node.changes, node.parameters)}`),
	use: (out, node) => out.write(`USE ${backQuoteIfNeeded(node.database)}`),
	explain: (out, node, frame) => {
		out.write(explainNames[node.type]);
		if (node.settings) out.write(` ${formatSettings(node.settings)}`);
		if (node.query) {
			out.newLine();
			writeStatement(out, node.query, frame);
		}
		writeOutput(out, node.output, frame);
	},
};

export function formatStatement(out: Printer, node: Exclude<Statement, SelectUnion>, frame: Frame): void {
	(writers[node.kind] as (out: Printer, node: Statement, frame: Frame) => void)(out, node, frame);
}
