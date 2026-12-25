import type {
	AlterNamedCollectionQuery,
	Assignment,
	ColumnDeclaration,
	ColumnsDefinition,
	ConstraintDeclaration,
	CreateAlertQuery,
	CreateFunctionQuery,
	CreateNamedCollectionQuery,
	CreateObject,
	CreateQuery,
	CreateTaskQuery,
	DictionaryAttribute,
	DictionaryDefinition,
	Expression,
	IndexDeclaration,
	Interval,
	IntervalUnit,
	KeyValueFunction,
	KeyValuePair,
	SettingChange,
	StorageDefinition,
	TableOverride,
	TtlElement,
} from "./ast.ts";
import { formatType } from "./data-type.ts";
import {
	type Frame,
	formatSettingName,
	formatSettings,
	type Printer,
	writeExpression,
	writeLines,
	writeList,
	writeSelect,
	writeUnion,
} from "./format.ts";
import { backQuote, backQuoteIfNeeded, quoteString } from "./quoting.ts";

/** Printing of `CREATE` statements and their parts. */

/** `database.name` */
export const nameOf = ({ database, table }: { database?: string; table?: string }): string =>
	[database, table]
		.filter((part) => part !== undefined)
		.map(backQuoteIfNeeded)
		.join(".");

// Columns

export function writeColumn(out: Printer, node: ColumnDeclaration, outer: Frame): void {
	const frame: Frame = { ...outer, needParens: false };
	out.write(backQuote(node.name));
	if (node.type) out.write(` ${formatType(node.type)}`);
	if (node.nullable !== undefined) out.write(node.nullable ? " NULL" : " NOT NULL");
	if (node.default) {
		out.write(` ${node.default.type.toUpperCase()}`);
		if (node.default.expression) writeExpression(out.write(" "), node.default.expression, frame);
	}
	if (node.comment !== undefined) out.write(` COMMENT ${quoteString(node.comment)}`);
	if (node.codec) writeExpression(out.write(" "), node.codec, frame);
	if (node.ttl) writeExpression(out.write(" TTL "), node.ttl, frame);
}

export function writeIndex(out: Printer, node: IndexDeclaration, frame: Frame): void {
	writeExpression(out.write(`${backQuoteIfNeeded(node.name)} `), node.expression, frame);
	writeExpression(out.write(" TYPE "), node.type, frame);
	out.write(` GRANULARITY ${node.granularity}`);
}

export function writeConstraint(out: Printer, node: ConstraintDeclaration, frame: Frame): void {
	writeExpression(out.write(`${backQuoteIfNeeded(node.name)} ${node.type.toUpperCase()} `), node.expression, frame);
}

/** Writes all columns, indices and constraints as one list. */
function writeColumnsDefinition(out: Printer, node: ColumnsDefinition, frame: Frame): void {
	const { columns, indices = [], constraints = [] } = node;
	writeLines(out, [...columns, ...indices, ...constraints], frame, (_, item, frame) => {
		if (item.kind === "column") writeColumn(out, item, frame);
		else if (item.kind === "index") writeIndex(out.write("INDEX "), item, frame);
		else writeConstraint(out.write("CONSTRAINT "), item, frame);
	});
}

const isEmptyDefinition = ({ columns, indices, constraints }: ColumnsDefinition): boolean =>
	columns.length === 0 && !indices?.length && !constraints?.length;

/** Writes lines in brackets of their own. */
function writeBlock(out: Printer, writeInside: () => void): void {
	out.newLine().write("(");
	writeInside();
	out.newLineOrNothing().write(")");
}

// Storage

export function writeAssignment(out: Printer, node: Assignment, frame: Frame): void {
	writeExpression(out.write(`${backQuoteIfNeeded(node.column)} = `), node.expression, frame);
}

function writeTtlElement(out: Printer, node: TtlElement, frame: Frame): void {
	writeExpression(out, node.expression, frame);
	if (node.destination) {
		const { type, name, ifExists } = node.destination;
		out.write(` TO ${type.toUpperCase()} ${ifExists ? "IF EXISTS " : ""}${quoteString(name)}`);
	}
	if (node.groupBy) {
		writeList(out.write(" GROUP BY "), node.groupBy, { ...frame, spaceBeforeList: false }, writeExpression);
		if (node.set && node.set.length > 0) writeList(out.write(" SET "), node.set, { ...frame, spaceBeforeList: false }, writeAssignment);
	}
	if (node.codec) writeExpression(out.write(" RECOMPRESS "), node.codec, frame);
	if (node.where) writeExpression(out.write(" WHERE "), node.where, frame);
}

export const writeTtl = (out: Printer, ttl: readonly TtlElement[], frame: Frame): void => writeList(out, ttl, frame, writeTtlElement);

/** The keys of a storage by the words in front of them. */
const keysOf = ({ partitionBy, primaryKey, orderBy, sampleBy }: StorageDefinition): [string, Expression | undefined][] => [
	["PARTITION BY", partitionBy],
	["PRIMARY KEY", primaryKey],
	["ORDER BY", orderBy],
	["SAMPLE BY", sampleBy],
];

export function writeStorage(out: Printer, node: StorageDefinition, frame: Frame): void {
	if (node.engine && node.engine.name !== "ExternalTable") writeExpression(out.newLine().write("ENGINE = "), node.engine, frame);
	for (const [words, key] of keysOf(node)) if (key) writeExpression(out.newLine().write(`${words} `), key, frame);
	if (node.ttl) writeTtl(out.newLine().write("TTL "), node.ttl, frame);
	if (node.settings && node.settings.length > 0) out.newLine().write(`SETTINGS ${formatSettings(node.settings)}`);
}

/** Writes what a table of another database gets in place of its own columns and keys. */
export function writeTableOverride(out: Printer, node: TableOverride, outer: Frame): void {
	const hasKeys = keysOf(node.storage).some(([, key]) => key) || node.storage.ttl !== undefined;
	if (node.name !== undefined) out.write(`TABLE OVERRIDE ${backQuote(node.name)}`);
	if (!node.columns && !hasKeys) return;
	const frame: Frame = node.name === undefined ? outer : { ...outer, indent: outer.indent + 1 };
	if (node.name !== undefined) out.newLine().write("(").newLineOrNothing();
	const indent = out.indent(frame);
	let isFirst = true;
	const startLine = () => {
		if (!isFirst) out.newLine();
		isFirst = false;
		return out.write(indent);
	};
	out.quoteAll(() => {
		if (node.columns) {
			startLine().write("COLUMNS").newLine(frame).write("(");
			writeColumnsDefinition(out, node.columns, { ...frame, listOnNewLine: true });
			out.newLineOrNothing().write(`${indent})`);
		}
		for (const [words, key] of keysOf(node.storage)) if (key) writeExpression(startLine().write(`${words} `), key, frame);
		if (node.storage.ttl) writeTtl(startLine().write("TTL "), node.storage.ttl, frame);
	});
	if (node.name !== undefined) out.newLineOrNothing().write(")");
}

// Dictionaries

function writeAttribute(out: Printer, node: DictionaryAttribute, outer: Frame): void {
	const frame: Frame = { ...outer, needParens: false };
	out.write(`${backQuote(node.name)} ${formatType(node.type)}`);
	if (node.default) writeExpression(out.write(" DEFAULT "), node.default, frame);
	if (node.expression) writeExpression(out.write(" EXPRESSION "), node.expression, frame);
	if (node.hierarchical) out.write(" HIERARCHICAL");
	if (node.bidirectional) out.write(" BIDIRECTIONAL");
	if (node.injective) out.write(" INJECTIVE");
	if (node.isObjectId) out.write(" IS_OBJECT_ID");
}

function writePairs(out: Printer, pairs: readonly KeyValuePair[], frame: Frame): void {
	pairs.forEach(({ key, value }, i) => {
		out.write(`${i > 0 ? " " : ""}${key.toUpperCase()} `);
		if (!Array.isArray(value)) {
			writeExpression(out, value, frame);
			return;
		}
		writePairs(out.write("("), value, frame);
		out.write(")");
	});
}

function writeKeyValueFunction(out: Printer, { name, pairs, noBrackets }: KeyValueFunction, frame: Frame): void {
	out.write(name.toUpperCase()).write(noBrackets ? "" : "(");
	writePairs(out, pairs, frame);
	if (!noBrackets) out.write(")");
}

function writeDictionary(out: Printer, node: DictionaryDefinition, frame: Frame): void {
	const { source, lifetime, layout, range, settings } = node;
	if (node.primaryKey) writeList(out.newLine().write("PRIMARY KEY "), node.primaryKey, frame, writeExpression);
	if (source) {
		writeKeyValueFunction(out.newLine().write("SOURCE("), source, frame);
		out.write(")");
	}
	if (lifetime) out.newLine().write(`LIFETIME(MIN ${lifetime.min} MAX ${lifetime.max})`);
	if (layout) {
		out.newLine().write(`LAYOUT(${layout.type.toUpperCase()}${layout.brackets ? "(" : ""}`);
		if (layout.parameters) writePairs(out, layout.parameters, frame);
		out.write(layout.brackets ? "))" : ")");
	}
	if (range) out.newLine().write(`RANGE(MIN ${range.min} MAX ${range.max})`);
	if (settings) out.newLine().write(`SETTINGS(${formatSettings(settings)})`);
}

// CREATE

const objectNames: Readonly<Record<CreateObject, string>> = {
	database: "DATABASE",
	stream: "STREAM",
	random_stream: "RANDOM STREAM",
	null_stream: "NULL STREAM",
	external_stream: "EXTERNAL STREAM",
	external_table: "EXTERNAL TABLE",
	dictionary: "DICTIONARY",
	view: "VIEW",
	materialized_view: "MATERIALIZED VIEW",
	scheduled_materialized_view: "SCHEDULED MATERIALIZED VIEW",
};

/** Writes the statement up to the name of what is created. */
function writeCreateHead(out: Printer, node: CreateQuery): void {
	const { object, attach, temporary, ifNotExists, uuid } = node;
	const isOther = object !== "database" && object !== "dictionary";
	let action = attach ? "ATTACH" : "CREATE";
	if (isOther && !attach && node.orReplace) action = "CREATE OR REPLACE";
	out.write(`${action} ${isOther && temporary ? "TEMPORARY " : ""}${node.input ? "INPUT" : objectNames[object]} `);
	out.write(`${ifNotExists ? "IF NOT EXISTS " : ""}${nameOf(node)}`);
	if (uuid !== undefined) out.write(` UUID '${uuid}'`);
}

export function writeCreate(out: Printer, node: CreateQuery, outer: Frame): void {
	const frame: Frame = { ...outer, needParens: false };
	writeCreateHead(out, node);
	const comment = () => {
		if (node.comment !== undefined) out.newLine().write(`COMMENT ${quoteString(node.comment)}`);
	};
	if (node.object === "database") {
		if (node.storage) writeStorage(out, node.storage, frame);
		if (node.overrides) {
			out.newLine();
			node.overrides.forEach((override, i) => {
				if (i > 0) out.write(",").newLine();
				writeTableOverride(out, override, frame);
			});
		}
		comment();
		return;
	}
	if (node.attachFrom !== undefined) out.write(` FROM ${quoteString(node.attachFrom)}`);
	if (node.to) out.write(` ${node.object === "view" ? "TO" : "INTO"} ${nameOf(node.to)}`);
	if (node.toInnerUuid !== undefined) out.write(` INTO INNER UUID '${node.toInnerUuid}'`);
	if (node.asTable) out.write(` AS ${nameOf(node.asTable)}`);
	const inBlock: Frame = { ...frame, listOnNewLine: true };
	const { columns, attributes } = node;
	if (columns && !isEmptyDefinition(columns)) writeBlock(out, () => writeColumnsDefinition(out, columns, inBlock));
	if (node.asFunction) writeExpression(out.write(" AS "), node.asFunction, frame);
	if (attributes) writeBlock(out, () => writeLines(out, attributes, inBlock, writeAttribute));
	if (node.script !== undefined) out.newLine().write(`AS $$${node.script}$$`);
	if (node.storage) writeStorage(out, node.storage, frame);
	if (node.dictionary) writeDictionary(out, node.dictionary, frame);
	if (node.select) {
		out.write(node.comment === undefined ? " AS" : " AS(").newLine();
		writeUnion(out, node.select, frame);
		if (node.comment !== undefined) out.write(")");
	}
	if (node.storageSettings) out.newLine().write(`STORAGE_SETTINGS ${formatSettings(node.storageSettings)}`);
	if (node.innerTtl) writeTtl(out.newLine().write("TTL "), node.innerTtl, frame);
	comment();
}

// Functions, alerts, tasks and other objects

interface Named {
	name: string;
	orReplace?: boolean;
	ifNotExists?: boolean;
}

/** `CREATE OR REPLACE WHAT IF NOT EXISTS name` */
export function formatCreateHead(what: string, { name, orReplace, ifNotExists, database }: Named & { database?: string }): string {
	return `CREATE ${orReplace ? "OR REPLACE " : ""}${what} ${ifNotExists ? "IF NOT EXISTS " : ""}${nameOf({ database, table: name })}`;
}

export function writeCreateFunction(out: Printer, node: CreateFunctionQuery, frame: Frame): void {
	const isRemote = node.language === "remote";
	out.write(formatCreateHead(node.aggregate ? "AGGREGATE FUNCTION" : isRemote ? "REMOTE FUNCTION" : "FUNCTION", node));
	if (node.returnType) {
		const args = (node.arguments ?? []).map(({ name, type }) => `${backQuoteIfNeeded(name)} ${formatType(type)}`);
		out.write(`(${args.join(", ")}) RETURNS ${formatType(node.returnType)}`);
		if (node.language === "javascript" || node.language === "python") out.write(` LANGUAGE ${node.language.toUpperCase()}`);
	}
	if (node.remote) {
		writePairs(out.write(" "), node.remote, frame);
		return;
	}
	out.write(" AS ");
	if (node.source !== undefined) out.write(`$$\n${node.source}\n$$`);
	if (node.body) writeExpression(out, node.body, frame);
	if (node.settings && node.settings.length > 0) out.write(` SETTINGS ${formatSettings(node.settings)}`);
}

const shortUnits: Readonly<Record<IntervalUnit, string>> = {
	nanosecond: "ns",
	microsecond: "us",
	millisecond: "ms",
	second: "s",
	minute: "m",
	hour: "h",
	day: "d",
	week: "w",
	month: "M",
	quarter: "q",
	year: "y",
};
const formatInterval = ({ value, unit }: Interval): string => `${value}${shortUnits[unit]}`;

export function writeCreateAlert(out: Printer, node: CreateAlertQuery): void {
	const { batch, limit } = node;
	out.write(formatCreateHead("ALERT", node));
	if (batch) out.write(`\nBATCH ${batch.size} ${batch.size > 1n ? "EVENTS" : "EVENT"} WITH TIMEOUT ${formatInterval(batch.timeout)}`);
	if (limit) out.write(`\nLIMIT ${limit.count} ${limit.count > 1n ? "ALERTS" : "ALERT"} PER ${formatInterval(limit.interval)}`);
	writeSelect(out.write(`\nCALL ${backQuoteIfNeeded(node.functionName)}\nAS `), node.select, { indent: 0 });
}

export function writeCreateTask(out: Printer, node: CreateTaskQuery): void {
	out.write(`${formatCreateHead("TASK", node)}\nSCHEDULE ${formatInterval(node.schedule)}`);
	if (node.timeout.value > 0) out.write(`\nTIMEOUT ${formatInterval(node.timeout)}`);
	if (node.checkpoint) out.write(`\nCHECKPOINT '${node.checkpoint}'`);
	if (node.into) out.write(`\nINTO ${nameOf(node.into)}`);
	out.write(`\nAS \n  ${node.sql}`);
}

const formatOverridable = (changes: readonly SettingChange[], overridable: Readonly<Record<string, boolean>> = {}): string =>
	changes
		.map((change) => {
			const flag = Object.hasOwn(overridable, change.name) ? overridable[change.name] : undefined;
			return formatSettings([change]) + (flag === undefined ? "" : flag ? " OVERRIDABLE" : " NOT OVERRIDABLE");
		})
		.join(", ");

export function writeCreateNamedCollection(out: Printer, node: CreateNamedCollectionQuery): void {
	out.write(`${formatCreateHead("NAMED COLLECTION", node)} AS ${formatOverridable(node.changes, node.overridable)}`);
}

export function writeAlterNamedCollection(out: Printer, node: AlterNamedCollectionQuery): void {
	out.write(`Alter NAMED COLLECTION ${backQuoteIfNeeded(node.name)}`);
	if (node.changes.length > 0) out.write(` SET ${formatOverridable(node.changes, node.overridable)}`);
	if (node.deleteKeys.length > 0) out.write(` DELETE ${node.deleteKeys.map(formatSettingName).join(", ")}`);
}
