import { aggregateCombinators, findAggregateFamily, isAggregateFunctionName } from "../aggregates/index.ts";
import { findFunction } from "../functions/function.ts";
import type {
	AlterQuery,
	ColumnDeclaration,
	CreateObject,
	FunctionCall,
	InsertQuery,
	QueryParameter,
	Statement,
	StorageDefinition,
	TableExpression,
	TypeNode,
} from "../parser/ast.ts";
import { type AnyNode, backQuoteIfNeeded, columnName, parseDataType, walk } from "../parser/index.ts";
import { typeFamilies } from "../storage/system/lists.ts";
import { findTableFunction } from "../storage/table-functions/registry.ts";
import { makeType } from "../types/index.ts";
import type { QueryContext } from "./context.ts";

/** What a statement names, for the log of queries. */

const kinds: Partial<Record<Statement["kind"], string>> = {
	union: "Select",
	insert: "Insert",
	create: "Create",
	drop: "Drop",
	alter: "Alter",
	rename: "Rename",
	system: "System",
	grant: "Grant",
	revoke: "Revoke",
};

/** `Select`, `Insert` and so on; undefined for statements that have no such name. */
export const kindOf = ({ kind }: Statement): string | undefined => kinds[kind];

export const quotedTable = (database: string, table: string): string => `${backQuoteIfNeeded(database)}.${backQuoteIfNeeded(table)}`;

export const usedKinds = [
	"aggregate_functions",
	"aggregate_function_combinators",
	"database_engines",
	"data_type_families",
	"dictionaries",
	"formats",
	"functions",
	"storages",
	"table_functions",
] as const;

/** The parts of the engine that a query has used, each kind by name. */
export type UsedNames = Readonly<Record<(typeof usedKinds)[number], Set<string>>>;

/** What a query has read and used. All names are quoted if they need it. */
export interface NamesOfQuery {
	readonly databases: Set<string>;
	readonly tables: Set<string>;
	readonly columns: Set<string>;
	readonly used: UsedNames;
}

const noNames = (): NamesOfQuery => ({
	databases: new Set(),
	tables: new Set(),
	columns: new Set(),
	used: Object.fromEntries(usedKinds.map((kind) => [kind, new Set<string>()])) as Record<(typeof usedKinds)[number], Set<string>>,
});

/** Adds the name of an aggregate function, and those of its combinators. */
function addAggregate(name: string, used: UsedNames): void {
	const family = findAggregateFamily(name);
	if (family) {
		used.aggregate_functions.add(family.name);
		return;
	}
	const suffix = aggregateCombinators().find((combinator) => name.toLowerCase().endsWith(combinator.name))?.name;
	if (suffix === undefined) return;
	used.aggregate_function_combinators.add(suffix);
	addAggregate(name.slice(0, -suffix.length), used);
}

const families = new Set(typeFamilies.map(([name]) => name));

function addType(type: string | TypeNode, used: UsedNames): void {
	try {
		const { name } = makeType(typeof type === "string" ? parseDataType(type) : type);
		for (const [word] of name.replace(/'[^']*'/g, "").matchAll(/\w+/g)) if (families.has(word)) used.data_type_families.add(word);
	} catch {
		// The query is going to fail for this type.
	}
}

function addCall({ name, args, compoundName }: FunctionCall, used: UsedNames): void {
	const definition = compoundName ? undefined : findFunction(name);
	if (definition) used.functions.add(definition.name);
	else if (isAggregateFunctionName(name)) addAggregate(name, used);
	const [value, type] = args;
	if (value && type?.kind === "literal" && type.value.type === "string" && /^_?cast$/i.test(name)) addType(type.value.value, used);
}

/** Names of the engines that `CREATE` uses without telling them. */
const usualStorages: Partial<Record<CreateObject, string>> = {
	stream: "Stream",
	view: "View",
	materialized_view: "MaterializedView",
	dictionary: "Dictionary",
};

/** Adds the functions, types and so on that a statement names. */
function addUsed(statement: Statement, used: UsedNames): void {
	// The function is made, but nothing of it runs.
	if (statement.kind === "create_function") return;
	if (statement.kind === "create" && !statement.storage?.engine) {
		const storage = usualStorages[statement.object];
		if (storage) used.storages.add(storage);
		for (const { type } of statement.attributes ?? []) addType(type, used);
	}
	const calls = new Set<AnyNode>();
	walk(statement as AnyNode, (node) => {
		if (node.kind === "table_expression" || node.kind === "insert") {
			const call = node.kind === "insert" ? (node as InsertQuery).tableFunction : (node as TableExpression).func;
			if (call && findTableFunction(call.name)) {
				used.table_functions.add(call.name);
				calls.add(call);
			}
		} else if (node.kind === "storage") {
			const { engine } = node as StorageDefinition;
			if (engine) {
				used.storages.add(engine.name);
				calls.add(engine);
			}
		} else if (node.kind === "column") {
			const { type, codec } = node as ColumnDeclaration;
			if (type) addType(type, used);
			// Codecs look like functions.
			if (codec) calls.add(codec);
		} else if (node.kind === "parameter") {
			used.functions.add("_cast");
			addType((node as QueryParameter).type, used);
		} else if (node.kind === "function") {
			if (!calls.has(node) && !(node as FunctionCall).lambda) addCall(node as FunctionCall, used);
			// Not the arguments of engines and codecs.
			return !(node as FunctionCall).noBrackets;
		}
		return undefined;
	});
}

/** Adds the columns that an `ALTER` names, and the tables that it moves data to or takes them from. */
function addCommands({ commands, object }: AlterQuery, table: string, { currentDatabase }: QueryContext, names: NamesOfQuery): void {
	for (const command of object === "database" ? [] : commands) {
		if ("column" in command) names.columns.add(`${table}.${command.column.name}`);
		if ("name" in command && typeof command.name === "object") names.columns.add(`${table}.${columnName(command.name)}`);
		if (command.kind === "rename_column") names.columns.add(`${table}.${columnName(command.to)}`);
		if (command.kind !== "replace_partition") continue;
		const { database = currentDatabase, table: other } = command.from;
		names.databases.add(database);
		names.tables.add(`${database}.${other}`);
	}
}

/** Statements about a table or a database, which the log names even if nothing is read of it. */
const ofTables: ReadonlySet<Statement["kind"]> = new Set([
	"create",
	"drop",
	"alter",
	"optimize",
	"check",
	"delete",
	"show_create",
	"exists",
]);

/** Adds the tables that a statement changes or tells about; what queries read comes in while they are planned. */
export function addTargets(statement: Statement, context: QueryContext, names: NamesOfQuery): void {
	const add = (database: string | undefined, table: string | undefined): void => {
		if (database === undefined && table === undefined) return;
		const own = database ?? context.currentDatabase;
		names.databases.add(backQuoteIfNeeded(own));
		if (table !== undefined) names.tables.add(quotedTable(own, table));
	};
	if (ofTables.has(statement.kind)) {
		const { database, table } = statement as { database?: string; table?: string };
		add(database, table);
		if (statement.kind === "create" && statement.asTable) add(statement.asTable.database, statement.asTable.table);
		if (statement.kind === "alter" && table !== undefined) {
			addCommands(statement, quotedTable(database ?? context.currentDatabase, table), context, names);
		}
	} else if (statement.kind === "rename") {
		for (const { from, to } of statement.elements) {
			add(from.database, from.table);
			add(to.database, to.table);
		}
	} else if (statement.kind === "insert" && context.insertTable) {
		const { database, name } = context.insertTable.id;
		names.databases.add(database);
		names.tables.add(`${database}.${name}`);
	}
}

/** What a statement names itself, before anything of it runs. */
export function namesOf(statement: Statement): NamesOfQuery {
	const names = noNames();
	addUsed(statement, names.used);
	return names;
}
