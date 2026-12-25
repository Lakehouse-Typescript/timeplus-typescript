import type {
	BackupElement,
	BackupQuery,
	DropObjectQuery,
	ExplainQuery,
	InsertQuery,
	OptimizeQuery,
	SelectUnion,
	ShowCreateObjectQuery,
	ShowQuery,
	Statement,
	SystemQuery,
	WatchQuery,
} from "./ast.ts";
import {
	writeCreateQuota,
	writeCreateRole,
	writeCreateRowPolicy,
	writeCreateSettingsProfile,
	writeCreateUser,
	writeDropAccessEntity,
	writeGrant,
	writeSetRole,
	writeShowEntities,
	writeShowGrants,
} from "./format-access.ts";
import { writeAlter, writePartition } from "./format-alter.ts";
import {
	formatCreateHead,
	nameOf,
	writeAlterNamedCollection,
	writeCreate,
	writeCreateAlert,
	writeCreateFunction,
	writeCreateNamedCollection,
	writeCreateTask,
	writeTableOverride,
} from "./format-create.ts";
import {
	type Frame,
	formatSettings,
	type Printer,
	writeExpression,
	writeList,
	writeOutput,
	writeStatement,
	writeTable,
	writeUnion,
} from "./format.ts";
import { backQuoteIfNeeded, formatLiteral, quoteString } from "./quoting.ts";

/** Printing of all statements other than `SELECT`. */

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
		writeWatch(out, node.watch);
	} else if (node.format !== undefined) next().write(`FORMAT ${node.format}`);
	else if (node.infile === undefined) next().write("VALUES");
}

function writeWatch(out: Printer, node: WatchQuery): void {
	out.write(`WATCH ${nameOf(node)}`);
	if (node.events) out.write(" EVENTS");
	if (node.limit?.kind === "literal") out.write(` LIMIT ${formatLiteral(node.limit.value)}`);
}

function writeExplain(out: Printer, node: ExplainQuery, frame: Frame): void {
	out.write(explainNames[node.type]);
	if (node.settings) out.write(` ${formatSettings(node.settings)}`);
	if (node.query) writeStatement(out.newLine(), node.query, frame);
	if (node.tableFunction) writeExpression(out.newLine(), node.tableFunction, frame);
	if (node.override) writeTableOverride(out.newLine(), node.override, frame);
}

// SHOW

const showWords: Readonly<Record<ShowQuery["what"], string>> = {
	streams: "STREAMS",
	views: "VIEWS",
	inputs: "INPUTS",
	dictionaries: "DICTIONARIES",
	databases: "DATABASES",
	clusters: "CLUSTERS",
	cluster: "CLUSTER",
	settings: "SETTINGS",
	filesystem_caches: "FILESYSTEM CACHES",
	processlist: "PROCESSLIST",
	functions: "FUNCTIONS",
	format_schemas: "FORMAT SCHEMAS",
	disks: "DISKS",
	storage_policies: "STORAGE POLICIES ",
	alerts: "ALERTS",
	tasks: "TASKS",
	access: "ACCESS",
	privileges: "PRIVILEGES",
};

function writeShow(out: Printer, node: ShowQuery, frame: Frame): void {
	out.write(`SHOW ${node.temporary ? "TEMPORARY " : ""}${node.changed ? "CHANGED " : ""}${showWords[node.what]}`);
	if (node.cluster !== undefined) out.write(` ${backQuoteIfNeeded(node.cluster)}`);
	const isTableList = ["streams", "views", "inputs", "dictionaries"].includes(node.what);
	if (node.from !== undefined) out.write(` FROM ${isTableList ? backQuoteIfNeeded(node.from) : node.from}`);
	if (node.schemaType) out.write(` TYPE ${node.schemaType}`);
	if (node.like) out.write(`${node.notLike ? " NOT" : ""}${node.caseInsensitiveLike ? " ILIKE " : " LIKE "}${quoteString(node.like)}`);
	if (node.where) writeExpression(out.write(" WHERE "), node.where, frame);
	if (node.limit) writeExpression(out.write(" LIMIT "), node.limit, frame);
}

const wordsOf = (object: string): string => object.toUpperCase().replaceAll("_", " ");

function writeShowCreateObject(out: Printer, { object, database, name, schemaType }: ShowCreateObjectQuery): void {
	// The names of alerts and tasks are not quoted here.
	const isPlain = object === "alert" || object === "task";
	const prefix = database === undefined ? "" : `${backQuoteIfNeeded(database)}.`;
	out.write(`SHOW CREATE ${wordsOf(object)} ${prefix}${isPlain ? name : backQuoteIfNeeded(name)}`);
	if (schemaType) out.write(` TYPE ${schemaType}`);
}

// Other statements

function writeDropObject(out: Printer, { object, database, name, ifExists, schemaType }: DropObjectQuery): void {
	const exists = ifExists && object !== "named_collection" ? "IF EXISTS " : "";
	out.write(`DROP ${wordsOf(object)} ${exists}${nameOf({ database, table: name })}`);
	if (schemaType) out.write(` TYPE ${backQuoteIfNeeded(schemaType)}`);
}

function writeOptimize(out: Printer, node: OptimizeQuery, frame: Frame): void {
	out.write(`OPTIMIZE STREAM ${nameOf(node)}`);
	if (node.partition) writePartition(out.write(" PARTITION "), node.partition, frame);
	if (node.final) out.write(" FINAL");
	if (node.deduplicate) out.write(" DEDUPLICATE");
	if (node.deduplicateBy) writeList(out.write(" BY "), node.deduplicateBy, frame, writeExpression);
}

function writeSystem(out: Printer, node: SystemQuery): void {
	out.write(`SYSTEM ${node.command}`);
	if (node.table !== undefined) out.write(` ${nameOf(node)}`);
	if (node.volume !== undefined) out.write(` ON VOLUME ${backQuoteIfNeeded(node.storagePolicy!)}.${backQuoteIfNeeded(node.volume)}`);
	if (node.shard !== undefined) out.write(String(node.shard));
	if (node.permanent) out.write(" PERMANENT");
	if (node.schemaCacheFormat !== undefined) out.write(` FOR ${node.schemaCacheFormat}`);
	if (node.logLevel !== undefined) out.write(` ${quoteString(node.logLevel)}`);
	if (node.loggerName) out.write(` FOR ${quoteString(node.loggerName)}`);
	if (!node.pythonPackage) return;
	const { name, version, requirements, indexUrl, extraIndexUrls = [] } = node.pythonPackage;
	if (requirements) out.write(` REQUIREMENTS ${quoteString(requirements)}`);
	else out.write(` ${quoteString(name ?? "")}${version ? ` ${quoteString(version)}` : ""}`);
	if (indexUrl) out.write(` INDEX_URL ${quoteString(indexUrl)}`);
	for (const url of extraIndexUrls) out.write(` EXTRA_INDEX_URL ${quoteString(url)}`);
}

function writeBackupElement(out: Printer, { type, name, newName, partitions }: BackupElement, isBackup: boolean, frame: Frame): void {
	const nameText = (name: BackupElement["name"]) => (name && nameOf(name) !== "" ? ` ${nameOf(name)}` : "");
	out.write(` ${wordsOf(type)}${nameText(name)}`);
	if (newName) out.write(` ${isBackup ? "AS" : "INTO"}${nameText(newName)}`);
	if (!partitions) return;
	out.write(partitions.length === 1 ? " PARTITION " : " PARTITIONS ");
	partitions.forEach((partition, i) => {
		writePartition(out.write(i > 0 ? ", " : " "), partition, frame);
	});
}

function writeBackup(out: Printer, node: BackupQuery, frame: Frame): void {
	const isBackup = node.kind === "backup";
	out.write(node.kind.toUpperCase());
	node.elements.forEach((element, i) => {
		writeBackupElement(i > 0 ? out.write(",") : out, element, isBackup, frame);
	});
	writeExpression(out.write(isBackup ? " TO " : " FROM "), node.backupName, frame);
	if (!node.settings && !node.baseBackupName) return;
	out.write(" SETTINGS ");
	if (node.baseBackupName) writeExpression(out.write("base_backup = "), node.baseBackupName, frame);
	if (node.settings) out.write(`${node.baseBackupName ? ", " : ""}${formatSettings(node.settings)}`);
}

/** The statement of a kind. Some kinds share a type, for example `GRANT` and `REVOKE`. */
type StatementOf<K, S = Statement> = S extends { kind: infer Kinds } ? (K extends Kinds ? S : never) : never;
type Writers = { [K in Exclude<Statement["kind"], "union">]: (out: Printer, node: StatementOf<K>, frame: Frame) => void };

const writers: Writers = {
	insert: writeInsert,
	watch: writeWatch,
	set: (out, node) => out.write(`SET ${formatSettings(node.changes, node.parameters)}`),
	use: (out, node) => out.write(`USE ${backQuoteIfNeeded(node.database)}`),
	explain: writeExplain,
	create: writeCreate,
	create_function: writeCreateFunction,
	create_alert: writeCreateAlert,
	create_task: writeCreateTask,
	create_named_collection: writeCreateNamedCollection,
	alter_named_collection: writeAlterNamedCollection,
	create_disk: (out, node, frame) => writeExpression(out.write(`${formatCreateHead("DISK", node)} AS `), node.definition, frame),
	create_storage_policy: (out, node) => out.write(`${formatCreateHead("STORAGE POLICY", node)} AS\n$$\n${node.config}\n$$\n`),
	create_format_schema: (out, node) =>
		out.write(`${formatCreateHead("FORMAT SCHEMA", node)} AS\n$$\n${node.body}\n$$\nTYPE ${backQuoteIfNeeded(node.type)}`),
	alter: writeAlter,
	drop: (out, node) => {
		const object = node.object === "external_table" ? "stream" : node.object;
		out.write(`${node.action.toUpperCase()} ${node.temporary ? "TEMPORARY " : ""}${wordsOf(object)} `);
		out.write(`${node.ifExists ? "IF EXISTS " : ""}${nameOf(node)}`);
		if (node.permanently) out.write(" PERMANENTLY");
		if (node.noDelay) out.write(" NO DELAY");
		if (node.cascade) out.write(" CASCADE");
	},
	drop_object: writeDropObject,
	rename: (out, { elements }) => {
		const texts = elements.map(({ from, to, ifExists }) => `${ifExists ? "IF EXISTS " : ""}${nameOf(from)} TO ${nameOf(to)}`);
		out.write(`RENAME TABLE ${texts.join(", ")}`);
	},
	optimize: writeOptimize,
	check: (out, node, frame) => {
		out.write(`${out.indent(frame)}CHECK TABLE ${nameOf(node)}`);
		if (node.partition) writePartition(out.write(" PARTITION "), node.partition, frame);
	},
	delete: (out, node, frame) => writeExpression(out.write(`DELETE FROM ${nameOf(node)} WHERE `), node.where, frame),
	transaction: (out, { action, snapshot }) =>
		out.write(
			action === "set_snapshot" ? `SET TRANSACTION SNAPSHOT ${snapshot}` : action === "begin" ? "BEGIN TRANSACTION" : wordsOf(action),
		),
	show: writeShow,
	show_create: (out, node) => out.write(`SHOW CREATE ${formatShown(node)}`),
	exists: (out, node) => out.write(`EXISTS ${formatShown(node)}`),
	show_create_object: writeShowCreateObject,
	describe: (out, node, frame) => writeTable(out.write("DESCRIBE STREAM "), node.table, frame),
	describe_cache: (out, node) => out.write(`DESCRIBE FILESYSTEM CACHE ${node.name}`),
	system: writeSystem,
	kill: (out, node, frame) => {
		writeExpression(out.write(`KILL ${node.object.toUpperCase()} WHERE `), node.where, frame);
		out.write(node.test ? " TEST" : node.sync ? " SYNC" : " ASYNC");
	},
	unsubscribe: (out, node, frame) => writeExpression(out.write("UNSUBSCRIBE TO "), node.id, frame),
	recover: (out, node, frame) => writeExpression(out.write("RECOVER FROM "), node.id, frame),
	backup: writeBackup,
	restore: writeBackup,
	create_user: writeCreateUser,
	create_role: writeCreateRole,
	create_quota: writeCreateQuota,
	create_row_policy: writeCreateRowPolicy,
	create_settings_profile: writeCreateSettingsProfile,
	drop_access_entity: writeDropAccessEntity,
	grant: writeGrant,
	revoke: writeGrant,
	set_role: writeSetRole,
	show_grants: writeShowGrants,
	show_access_entities: writeShowEntities,
	show_create_access_entity: writeShowEntities,
};

const formatShown = (node: { object: string; temporary?: boolean; database?: string; table?: string }): string =>
	`${node.temporary ? "TEMPORARY " : ""}${wordsOf(node.object)} ${nameOf(node)}`;

export function formatStatement(out: Printer, node: Exclude<Statement, SelectUnion>, frame: Frame): void {
	(writers[node.kind] as (out: Printer, node: Statement, frame: Frame) => void)(out, node, frame);
	if ("output" in node) writeOutput(out, node.output, frame);
}
