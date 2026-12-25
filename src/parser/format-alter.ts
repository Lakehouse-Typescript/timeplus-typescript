import type { AlterCommand, AlterQuery, Identifier, MoveDestination, Partition, PartitionOrPart } from "./ast.ts";
import { nameOf, writeAssignment, writeColumn, writeConstraint, writeIndex, writeTtl } from "./format-create.ts";
import { type Frame, formatSettingName, formatSettings, type Printer, writeExpression, writeList, writeUnion } from "./format.ts";
import { quoteString } from "./quoting.ts";

/** Printing of `ALTER`. */

export function writePartition(out: Printer, node: Partition, frame: Frame): void {
	if (node.value) writeExpression(out, node.value, frame);
	else out.write(node.all ? "ALL" : `ID ${quoteString(node.id ?? "")}`);
}

/** Writes `ACTION PARTITION …` or `ACTION PART '…'`. */
function writePart(out: Printer, action: string, node: PartitionOrPart, frame: Frame): void {
	if (node.kind === "part") out.write(`${action} PART ${quoteString(node.name)}`);
	else writePartition(out.write(`${action} PARTITION `), node, frame);
}

const formatDestination = (to: MoveDestination): string =>
	to.type === "table"
		? ` TO TABLE ${nameOf({ database: to.database, table: to.name })}`
		: ` TO ${to.type === "shard" ? "" : `${to.type.toUpperCase()} `}${quoteString(to.name)}`;

type Writers = { [K in AlterCommand["kind"]]: (out: Printer, node: Extract<AlterCommand, { kind: K }>, frame: Frame) => void };

const ifExists = (node: { ifExists?: boolean }) => (node.ifExists ? "IF EXISTS " : "");
const ifNotExists = (node: { ifNotExists?: boolean }) => (node.ifNotExists ? "IF NOT EXISTS " : "");

/** For commands on something with a name: `DROP COLUMN IF EXISTS name IN PARTITION …`. */
const named =
	(words: string, { quietExists = false } = {}) =>
	(out: Printer, node: { name: Identifier; ifExists?: boolean; partition?: Partition }, frame: Frame): void => {
		writeExpression(out.write(`${words} ${quietExists ? "" : ifExists(node)}`), node.name, frame);
		writeInPartition(out, node, frame);
	};

function writeInPartition(out: Printer, { partition }: { partition?: Partition }, frame: Frame): void {
	if (partition) writePartition(out.write(" IN PARTITION "), partition, frame);
}

const frozen = (word: string) => (out: Printer, node: { partition?: Partition; name?: string }, frame: Frame) => {
	out.write(word);
	if (node.partition) writePartition(out.write(" PARTITION "), node.partition, frame);
	if (node.name) out.write(` WITH NAME ${quoteString(node.name)}`);
};

const writers: Writers = {
	add_column: (out, node, frame) => writeColumn(out.write(`ADD COLUMN ${ifNotExists(node)}`), node.column, frame),
	modify_column: (out, node, frame) => {
		writeColumn(out.write(`MODIFY COLUMN ${ifExists(node)}`), node.column, frame);
		if (node.remove) out.write(` REMOVE ${node.remove.toUpperCase()}`);
	},
	drop_column: named("DROP COLUMN"),
	clear_column: named("CLEAR COLUMN"),
	rename_column: (out, node, frame) => {
		writeExpression(out.write(`RENAME COLUMN ${ifExists(node)}`), node.name, frame);
		writeExpression(out.write(" TO "), node.to, frame);
	},
	materialize_column: named("MATERIALIZE COLUMN"),
	comment_column: (out, node, frame) => {
		writeExpression(out.write(`COMMENT COLUMN ${ifExists(node)}`), node.name, frame);
		out.write(` ${quoteString(node.comment)}`);
	},
	add_index: (out, node, frame) => writeIndex(out.write(`ADD INDEX ${ifNotExists(node)}`), node.index, frame),
	drop_index: named("DROP INDEX"),
	clear_index: named("CLEAR INDEX"),
	materialize_index: (out, node, frame) => {
		named("MATERIALIZE INDEX", { quietExists: true })(out, node, frame);
		if (node.withClear) out.write(" WITH CLEAR");
	},
	add_constraint: (out, node, frame) => writeConstraint(out.write(`ADD CONSTRAINT ${ifNotExists(node)}`), node.constraint, frame),
	drop_constraint: named("DROP CONSTRAINT"),
	drop_partition: (out, node, frame) => writePart(out, node.detach ? "DETACH" : "DROP", node.partition, frame),
	drop_detached_partition: (out, node, frame) => writePart(out, "DROP DETACHED", node.partition, frame),
	attach_partition: (out, node, frame) => writePart(out, "ATTACH", node.partition, frame),
	move_partition: (out, node, frame) => {
		writePart(out, "MOVE", node.partition, frame);
		out.write(formatDestination(node.to));
	},
	replace_partition: (out, node, frame) => {
		writePart(out, node.replace ? "REPLACE" : "ATTACH", node.partition, frame);
		out.write(` FROM ${nameOf(node.from)}`);
	},
	fetch_partition: (out, node, frame) => {
		writePart(out, "FETCH", node.partition, frame);
		out.write(` FROM ${quoteString(node.from)}`);
	},
	freeze: frozen("FREEZE"),
	unfreeze: frozen("UNFREEZE"),
	modify_order_by: (out, node, frame) => writeExpression(out.write("MODIFY ORDER BY "), node.expression, frame),
	modify_sample_by: (out, node, frame) => writeExpression(out.write("MODIFY SAMPLE BY "), node.expression, frame),
	remove_sample_by: (out) => out.write("REMOVE SAMPLE BY"),
	modify_ttl: (out, node, frame) => writeTtl(out.write("MODIFY TTL "), node.ttl, frame),
	materialize_ttl: (out, node, frame) => writeInPartition(out.write("MATERIALIZE TTL"), node, frame),
	remove_ttl: (out) => out.write("REMOVE TTL"),
	delete: (out, node, frame) => {
		writeInPartition(out.write("DELETE"), node, frame);
		writeExpression(out.write(" WHERE "), node.where, frame);
	},
	update: (out, node, frame) => {
		writeList(out.write("UPDATE "), node.assignments, frame, writeAssignment);
		writeInPartition(out, node, frame);
		writeExpression(out.write(" WHERE "), node.where, frame);
	},
	modify_setting: (out, node) => out.write(`MODIFY SETTING ${formatSettings(node.settings)}`),
	reset_setting: (out, node) => out.write(`RESET SETTING ${node.names.map(formatSettingName).join(", ")}`),
	modify_query_setting: (out, node) => out.write(`MODIFY QUERY SETTING ${formatSettings(node.settings)}`),
	reset_query_setting: (out, node) => out.write(`RESET QUERY SETTING ${node.names.map(formatSettingName).join(", ")}`),
	modify_query: (out, node, frame) => writeUnion(out.write("MODIFY QUERY ").newLine(), node.select, frame),
	modify_comment: (out, node) => out.write(`MODIFY COMMENT ${quoteString(node.comment)}`),
	modify_database_setting: (out, node) => out.write(`MODIFY SETTING ${formatSettings(node.settings)}`),
};

export function writeAlter(out: Printer, node: AlterQuery, outer: Frame): void {
	const frame: Frame = { ...outer, needParens: false };
	out.write(`${out.indent(frame)}ALTER ${node.object.toUpperCase()} ${nameOf(node)}`);
	const inner: Frame = { ...frame, indent: frame.indent + 1 };
	node.commands.forEach((command, i) => {
		// Commands have lines of their own also where all the rest is on one line.
		out.write(`${i > 0 ? "," : ""}\n${"  ".repeat(inner.indent)}`);
		(writers[command.kind] as (out: Printer, node: AlterCommand, frame: Frame) => void)(out, command, inner);
	});
}
