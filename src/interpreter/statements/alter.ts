import { Block } from "../../common/block.ts";
import { checkCodec } from "../../common/compression/index.ts";
import { DbError } from "../../common/errors.ts";
import { hintsSuffix } from "../../common/hints.ts";
import { type AlterCommand, type AnyNode, backQuote, type CreateQuery, type SelectQuery, walk } from "../../parser/index.ts";
import { alterName, applyCommands, hasNested, hasOwnPrimaryKey, partitionCommandName } from "../../storage/alter-commands.ts";
import type { Database } from "../../storage/catalog.ts";
import { type ColumnDescription, ColumnsDescription } from "../../storage/columns.ts";
import { sharedEngines } from "../../storage/definition-history.ts";
import { type ColumnDefault, checkDefaults } from "../../storage/make-columns.ts";
import {
	alterTypeOf,
	type MutationCommand,
	type PartitionCommand,
	type PartitionResult,
	type Table,
	type TableId,
	type TableMetadata,
} from "../../storage/table.ts";
import { isMaterializedView } from "../../storage/view-kinds.ts";
import { type DataType, makeType, types } from "../../types/index.ts";
import type { QueryContext } from "../context.ts";
import { addDefaultDatabase } from "../default-database.ts";
import { checkNoViews } from "../dependent-views.ts";
import { registerStatement } from "../execute.ts";
import { applyWithSubquery, collectRequiredColumns, normalizeFunctionNames } from "../rewrite/index.ts";
import { QueryRewriteContext } from "../rewrite-context.ts";
import { checkWritable, databaseOf, isStreaming, nameOf, nameWithUuid, nothing, rowsOf } from "./common.ts";
import { declarationsOf } from "./create.ts";
import { dependenciesOf } from "./dependencies.ts";

/** `ALTER`: changes of the definition of a table, of its rows, and of whole partitions. */

const forRows: ReadonlySet<AlterCommand["kind"]> = new Set([
	"delete",
	"update",
	"materialize_column",
	"materialize_index",
	"materialize_ttl",
]);

const forPartitions: ReadonlySet<AlterCommand["kind"]> = new Set([
	"drop_partition",
	"drop_detached_partition",
	"attach_partition",
	"move_partition",
	"replace_partition",
	"fetch_partition",
	"freeze",
	"unfreeze",
]);

/** What can be done to something that is read as a stream. */
const forStreams: ReadonlySet<AlterCommand["kind"]> = new Set([
	"drop_partition",
	"modify_ttl",
	"remove_ttl",
	"modify_setting",
	"reset_setting",
	"modify_database_setting",
	"modify_query",
	"modify_query_setting",
	"reset_query_setting",
	"add_column",
	"rename_column",
	"add_index",
	"materialize_index",
	"drop_index",
	"clear_index",
	"update",
	"modify_comment",
]);

/** Streams, and views that read from one, allow less than other tables. */
function checkStreaming({ engine }: Table, command: AlterCommand): void {
	if (!forStreams.has(command.kind)) {
		const type = command.kind === "modify_comment" ? "MODIFY_COMMENT" : alterTypeOf(command);
		throw new DbError("NOT_IMPLEMENTED", `ALTER STREAM command '${type}' is not allowed`);
	}
	if (command.kind === "add_index" && engine !== "Stream") {
		throw new DbError("NOT_IMPLEMENTED", `ADD_INDEX is not supported by storage ${engine}`);
	}
}

/** Finds what is wrong with a command whatever the table is. This comes up before anything about the commands in front of it. */
function checkAlone(command: AlterCommand): void {
	const again = (names: readonly string[]): string | undefined => names.find((name, i) => names.indexOf(name) !== i);
	switch (command.kind) {
		case "add_column":
		case "modify_column": {
			const { type, codec, default: made } = command.column;
			if (type) makeType(type);
			if (command.kind === "modify_column" || !codec || made?.type !== "alias") return;
			throw new DbError("BAD_ARGUMENTS", "Cannot specify codec for column type ALIAS");
		}
		case "update": {
			const name = again(command.assignments.map(({ column }) => column));
			if (name === undefined) return;
			const message = `Multiple assignments in the single statement to column ${backQuote(name)}`;
			throw new DbError("MULTIPLE_ASSIGNMENTS_TO_COLUMN", message);
		}
		case "reset_setting":
		case "reset_query_setting": {
			const name = again(command.names);
			if (name !== undefined) throw new DbError("BAD_ARGUMENTS", `Duplicate setting name ${backQuote(name)}`);
		}
	}
}

const nestedName = (name: string): string => name.split(".", 1)[0]!;

/** Checks commands one after the other against the columns that there are when their turn comes. */
class CommandChecker {
	readonly #table: Table;
	readonly #context: QueryContext;
	#columns: ColumnDescription[];
	readonly #modified = new Set<string>();
	readonly #renamed = new Set<string>();
	readonly #defaults: ColumnDefault[] = [];

	constructor(table: Table, context: QueryContext) {
		this.#table = table;
		this.#context = context;
		this.#columns = [...table.metadata.columns];
	}

	#find(name: string): ColumnDescription | undefined {
		return this.#columns.find((column) => column.name === name);
	}

	#has(name: string): boolean {
		return this.#find(name) !== undefined || hasNested(this.#columns, name);
	}

	#missing(name: string, verb: string, start = "Wrong column name. Cannot"): DbError {
		const hints = hintsSuffix(new ColumnsDescription(this.#columns).hints(name));
		return new DbError("NOT_FOUND_COLUMN_IN_BLOCK", `${start} find column ${backQuote(name)} to ${verb}${hints}`);
	}

	/** The engines that delete rows by marking them need a column of their own. */
	#checkReserved(name: string, start: string): void {
		const { engine } = this.#table;
		if (name !== "_row_exists" || (engine !== "Stream" && !engine.endsWith("MergeTree"))) return;
		throw new DbError("ILLEGAL_COLUMN", `${start}: this column name is reserved for lightweight delete feature`);
	}

	async check(commands: readonly AlterCommand[]): Promise<void> {
		for (const [i, command] of commands.entries()) this.#check(command, commands.slice(i + 1));
		if (this.#columns.length === 0 && this.#table.metadata.columns.size > 0) {
			throw new DbError("BAD_ARGUMENTS", "Cannot DROP or CLEAR all columns");
		}
		const source = this.#columns.filter(({ defaultKind }) => defaultKind !== "ephemeral").map(({ name, type }) => ({ name, type }));
		await checkDefaults(this.#defaults, source, this.#context);
	}

	#check(command: AlterCommand, later: readonly AlterCommand[]): void {
		const { features, engine, metadata } = this.#table;
		const hasTtl = command.kind === "modify_ttl" || ("column" in command && command.column.ttl !== undefined);
		if (hasTtl && !features.ttl) throw new DbError("BAD_ARGUMENTS", `Engine ${engine} doesn't support TTL clause`);
		switch (command.kind) {
			case "add_column":
				this.#checkNew(command);
				break;
			case "modify_column":
				this.#checkModified(command);
				break;
			case "drop_column":
			case "clear_column":
				this.#checkDropped(command);
				break;
			case "comment_column": {
				const name = alterName(command.name);
				if (!this.#find(name) && !command.ifExists) throw this.#missing(name, "comment");
				break;
			}
			case "rename_column":
				this.#checkRenamed(command, later);
				break;
			case "modify_setting":
			case "reset_setting":
				if (features.settings || this.#table.definition?.storage?.settings || metadata.settings.length > 0) break;
				throw new DbError("BAD_ARGUMENTS", "Cannot alter settings, because the engine doesn't support settings changes");
			case "remove_ttl":
				if (!metadata.ttl?.definition.length) {
					throw new DbError("BAD_ARGUMENTS", "Stream doesn't have any TTL expression, cannot remove");
				}
				break;
			case "remove_sample_by":
				if (!metadata.samplingKey) throw new DbError("BAD_ARGUMENTS", "Stream doesn't have SAMPLE BY, cannot remove");
				break;
			case "modify_query_setting":
			case "reset_query_setting":
				if (!metadata.select) throw new DbError("BAD_ARGUMENTS", "Cannot alter query setting, cannot find inner select query");
				break;
		}
	}

	#checkCodec(codec: Parameters<typeof checkCodec>[0], type: DataType | undefined): void {
		const { settings } = this.#context;
		checkCodec(codec, type, {
			allowSuspicious: settings.bool("allow_suspicious_codecs"),
			allowExperimental: settings.bool("allow_experimental_codecs"),
		});
	}

	#checkNew({ column, ifNotExists }: Extract<AlterCommand, { kind: "add_column" }>): void {
		const { name, codec, default: made } = column;
		const start = `Cannot add column ${backQuote(name)}`;
		if (this.#has(name)) {
			if (ifNotExists) return;
			throw new DbError("DUPLICATE_COLUMN", `${start}: column with this name already exists`);
		}
		if (!column.type) throw new DbError("BAD_ARGUMENTS", `Data type have to be specified for column ${backQuote(name)} to add`);
		this.#checkReserved(name, start);
		const type = makeType(column.type);
		if (codec) this.#checkCodec(codec, type);
		this.#columns.push({ name, type, comment: "" });
		if (made?.expression) this.#defaults.push({ name, type, expression: made.expression });
	}

	#checkModified({ column, ifExists, remove }: Extract<AlterCommand, { kind: "modify_column" }>): void {
		const { name, codec, default: made } = column;
		const old = this.#find(name);
		if (!old) {
			if (ifExists) return;
			throw this.#missing(name, "modify", "Wrong column. Cannot");
		}
		if (this.#renamed.has(name)) {
			throw new DbError("NOT_IMPLEMENTED", `Cannot rename and modify the same column ${backQuote(name)} in a single ALTER query`);
		}
		const type = column.type && makeType(column.type);
		if (codec) this.#checkCodec(codec, type);
		if (remove) this.#checkRemoved(old, remove);
		this.#modified.add(name);
		const expression = made?.expression ?? (type && old.defaultExpression);
		if (expression) this.#defaults.push({ name, type: type ?? old.type, expression });
	}

	#checkRemoved(column: ColumnDescription, property: NonNullable<Extract<AlterCommand, { kind: "modify_column" }>["remove"]>): void {
		const name = backQuote(column.name);
		const word = property.toUpperCase();
		const wrong = (message: string): DbError => new DbError("BAD_ARGUMENTS", message);
		if (property === "default" || property === "materialized" || property === "alias") {
			const { defaultKind, defaultExpression } = column;
			if (!defaultExpression) throw wrong(`Column ${name} doesn't have ${word}, cannot remove it`);
			if (defaultKind === property) return;
			const own = defaultKind!.toUpperCase();
			throw wrong(`Cannot remove ${word} from column ${name}, because column default type is ${own}. Use REMOVE ${own} to delete it`);
		}
		if (column[property]) return;
		throw wrong(`Column ${name} doesn't have ${property === "comment" ? word : "TTL"}, cannot remove it`);
	}

	#checkDropped(command: Extract<AlterCommand, { kind: "drop_column" | "clear_column" }>): void {
		const name = alterName(command.name);
		const clears = command.kind === "clear_column";
		if (clears && name === "_row_exists") {
			throw new DbError("NO_SUCH_COLUMN_IN_STREAM", `There is no column ${name} in stream`);
		}
		if (!this.#has(name)) {
			if (command.ifExists) return;
			throw this.#missing(name, "drop");
		}
		for (const column of clears ? [] : this.#columns) {
			if (!column.defaultExpression || !collectRequiredColumns(column.defaultExpression).names.has(name)) continue;
			const message = `Cannot drop column ${backQuote(name)}, because column ${backQuote(column.name)} depends on it`;
			throw new DbError("ILLEGAL_COLUMN", message);
		}
		const isWhole = this.#find(name) !== undefined;
		this.#columns = this.#columns.filter((column) => (isWhole ? column.name !== name : !column.name.startsWith(`${name}.`)));
	}

	#checkRenamed(command: Extract<AlterCommand, { kind: "rename_column" }>, later: readonly AlterCommand[]): void {
		const [from, to] = [alterName(command.name), alterName(command.to)];
		for (const other of later) {
			if (other.kind !== "rename_column") continue;
			const next = alterName(other.name);
			if (next === to) {
				throw new DbError("NOT_IMPLEMENTED", "Transitive renames in a single ALTER query are not allowed (don't make sense)");
			}
			if (next !== from) continue;
			throw new DbError("BAD_ARGUMENTS", `Cannot rename column '${backQuote(from)}' to two different names in a single ALTER query`);
		}
		if (hasNested(this.#columns, from)) throw new DbError("NOT_IMPLEMENTED", "Cannot rename whole Nested struct");
		const old = this.#find(from);
		if (!old) {
			if (command.ifExists) return;
			throw this.#missing(from, "rename");
		}
		const start = `Cannot rename to ${backQuote(to)}`;
		if (this.#find(to)) throw new DbError("DUPLICATE_COLUMN", `${start}: column with this name already exists`);
		this.#checkReserved(to, start);
		if (this.#modified.has(from)) {
			throw new DbError("NOT_IMPLEMENTED", `Cannot rename and modify the same column ${backQuote(from)} in a single ALTER query`);
		}
		const [fromNested, toNested] = [nestedName(from), nestedName(to)];
		if (fromNested !== from && toNested !== to) {
			if (fromNested === toNested) return;
			throw new DbError("BAD_ARGUMENTS", "Cannot rename column from one nested name to another");
		}
		if (fromNested !== from || toNested !== to) {
			throw new DbError("BAD_ARGUMENTS", "Cannot rename column from nested struct to normal column and vice versa");
		}
		this.#columns = this.#columns.map((column) => (column === old ? { ...column, name: to } : column));
		this.#renamed.add(from).add(to);
	}
}

/** Writes a changed definition into the query that would make the table. */
function changedQuery(query: CreateQuery, metadata: TableMetadata, commands: readonly AlterCommand[]): CreateQuery {
	const hasColumns = query.columns !== undefined;
	const canLackColumns =
		query.object === "dictionary" || query.object === "external_stream" || query.object === "external_table" || metadata.columns.size === 0;
	if (query.asFunction && !hasColumns) {
		const message = `Cannot alter stream ${backQuote(query.table!)} because it was created AS function and doesn't have structure in metadata`;
		throw new DbError("NOT_IMPLEMENTED", message);
	}
	const changed: CreateQuery = { ...query };
	if (!canLackColumns) {
		const { indexes = [], constraints = [], projections = [] } = metadata;
		const named = projections.filter(({ implicit }) => !implicit);
		changed.columns = {
			kind: "columns_definition",
			columns: declarationsOf(metadata.columns),
			...(indexes.length > 0 && { indices: indexes.map(({ definition }) => definition) }),
			...(constraints.length > 0 && { constraints: constraints.map(({ definition }) => definition) }),
			...(named.length > 0 && { projections: named.map(({ definition }) => definition) }),
		};
	}
	if (metadata.select) {
		if (!query.select) throw new DbError("LOGICAL_ERROR", "AST subtree not found in children");
		changed.select = metadata.select;
	}
	const { storage } = query;
	if (storage && (storage.partitionBy || storage.primaryKey || storage.orderBy || storage.sampleBy || storage.settings)) {
		const { partitionKey, sortingKey, primaryKey, samplingKey, ttl, settings } = metadata;
		const { sampleBy, ttl: _, ...rest } = storage;
		changed.storage = {
			...rest,
			...(partitionKey && { partitionBy: partitionKey.definition }),
			...(sortingKey && { orderBy: sortingKey.definition }),
			...(hasOwnPrimaryKey(metadata) && { primaryKey: primaryKey!.definition }),
			...(samplingKey && { sampleBy: samplingKey.definition }),
			...(ttl && { ttl: [...ttl.definition] }),
			...((settings.length > 0 || storage.settings) && { settings: [...settings] }),
		};
	}
	if (isMaterializedView(query.object)) {
		const { ttl, settings } = metadata;
		if (query.storageSettings || commands.some(({ kind }) => kind === "modify_setting" || kind === "reset_setting")) {
			changed.storageSettings = [...settings];
		}
		if (ttl?.definition.length) changed.innerTtl = [...ttl.definition];
		else delete changed.innerTtl;
	}
	if (metadata.comment) changed.comment = metadata.comment;
	else delete changed.comment;
	return changed;
}

/** Engines whose definitions are shared by a cluster, and what can be changed there. */
const forShared: ReadonlySet<AlterCommand["kind"]> = new Set([
	"modify_setting",
	"modify_query_setting",
	"reset_query_setting",
	"add_index",
	"drop_index",
	"clear_index",
	"add_column",
	"rename_column",
	"modify_ttl",
	"remove_ttl",
	"modify_query",
	"modify_comment",
]);

async function alterDefinition(table: Table, commands: readonly AlterCommand[], context: QueryContext): Promise<void> {
	await new CommandChecker(table, context).check(commands);
	await table.checkAlter(commands, context, (target, column) => checkNoViews(target, column, context));
	const metadata = applyCommands(table.metadata, commands, context);
	const [first] = commands;
	if (sharedEngines.has(table.engine) && !forShared.has(first!.kind)) {
		const message = `Alter command='${alterTypeOf(first!)}' is not supported for storage engine='${table.engine}' yet`;
		throw new DbError("NOT_IMPLEMENTED", message);
	}
	const save = async (): Promise<void> => {
		if (table.definition) table.definition = changedQuery(table.definition, metadata, commands);
		await databaseOf(context.catalog.getDatabase(table.id.database)).save(table, context.session.user);
		if (table.definition) context.catalog.dependencies.set(table.id, dependenciesOf(table.definition, context));
	};
	await table.alter({ commands, metadata, save }, context);
}

const resultColumns: readonly (readonly [name: string, field: keyof PartitionResult, isAlways?: true])[] = [
	["command_type", "command", true],
	["partition_id", "partitionId", true],
	["part_name", "part", true],
	["old_part_name", "oldPart"],
	["backup_name", "backupName"],
	["backup_path", "backupPath"],
	["part_backup_path", "partBackupPath"],
];

async function alterPartitions(table: Table, commands: readonly PartitionCommand[], context: QueryContext) {
	const [first] = commands;
	if (!table.features.partitions) {
		throw new DbError(
			"NOT_IMPLEMENTED",
			`Unsupported ${partitionCommandName(first!)} alter type for storage ${table.engine}, only support to drop partition for Stream or MergeTree now`,
		);
	}
	const results = await table.alterPartitions(commands, context);
	if (!context.settings.bool("alter_partition_verbose_result")) return nothing;
	const columns = resultColumns.flatMap(([name, field, isAlways]) => {
		const values = results.map((result) => result[field] ?? "");
		if (!isAlways && values.every((value) => value === "")) return [];
		return [{ name, type: types.string, column: types.string.columnOf(values) }];
	});
	return rowsOf(new Block(columns, results.length));
}

function alterDatabase({ engine }: Database, commands: readonly AlterCommand[]): never {
	if (commands.some(({ kind }) => kind !== "modify_database_setting")) {
		throw new DbError("NOT_IMPLEMENTED", "Unsupported alter type for database engines");
	}
	const message = `Database engine ${engine} either does not support settings, or does not support altering settings`;
	throw new DbError("NOT_IMPLEMENTED", message);
}

registerStatement("alter", async (query, context) => {
	const { catalog, currentDatabase } = context;
	normalizeFunctionNames(query, new QueryRewriteContext(context));
	const { object, commands } = query;
	if (object === "database") return alterDatabase(catalog.getDatabase(query.database!), commands);
	if (object === "input") throw new DbError("NOT_IMPLEMENTED", "ALTER INPUT is not supported yet");
	const id: TableId = { database: query.database ?? currentDatabase, name: query.table! };
	const table = catalog.get(id);
	checkWritable(table);
	if (object === "view" && !table.engine.endsWith("View")) {
		throw new DbError("INCORRECT_QUERY", `It ${nameOf(table.id)} is not a View`);
	}
	for (const command of commands) {
		walk(command as unknown as AnyNode, (node) => {
			if (node.kind !== "select") return undefined;
			applyWithSubquery(node as SelectQuery);
			return false;
		});
		addDefaultDatabase(command, table.id.database, context);
	}

	const streaming = await isStreaming(table, context);
	for (const command of commands) {
		if (streaming) checkStreaming(table, command);
		checkAlone(command);
		if (command.kind !== "materialize_ttl" || table.metadata.ttl?.definition.length || table.metadata.columnTtl?.size) continue;
		throw new DbError("INCORRECT_QUERY", `Cannot MATERIALIZE TTL as there is no TTL set for stream ${nameWithUuid(table.id)}`);
	}
	const rows = commands.filter(({ kind }) => forRows.has(kind)) as MutationCommand[];
	const partitions = commands.filter(({ kind }) => forPartitions.has(kind)) as PartitionCommand[];
	const definition = commands.filter(({ kind }) => !forRows.has(kind) && !forPartitions.has(kind));
	if (rows.length > 0) await table.mutate(rows, context);
	const result = partitions.length > 0 ? await alterPartitions(table, partitions, context) : nothing;
	if (definition.length > 0) await alterDefinition(table, definition, context);
	return result;
});
