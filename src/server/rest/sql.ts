import { decodeUtf8, encodeUtf8 } from "../../common/bstr.ts";
import { DbError } from "../../common/errors.ts";
import { prepareStatement } from "../../interpreter/execute.ts";
import { interpretQuery, type QueryInterpreter } from "../../interpreter/query.ts";
import { analyzedKey, type PreparedSelect } from "../../interpreter/select.ts";
import type {
	DropObjectQuery,
	SelectUnion,
	ShowCreateObjectQuery,
	ShowCreateQuery,
	ShowQuery,
	Statement,
	TableExpression,
} from "../../parser/ast.ts";
import { cloneNode, columnName, formatNode, parseStatement, walk } from "../../parser/index.ts";
import { nameOf } from "../../storage/table.ts";
import { errorMessage } from "../error-text.ts";
import { checkSchema, type Json, type Schema, textOf } from "./json.ts";
import type { Answer, RestRequest } from "./request.ts";

/** `/v1/sqlanalyzer` tells what a query is about, `/v1/sqlformat` lays it out. */

const schema: Schema = { required: { query: "string" } };

/** Kinds of statements whose names are not just those in capitals. */
const statementTypes: Partial<Record<Statement["kind"], string>> = {
	union: "SELECT",
	delete: "UNKNOWN",
	transaction: "UNKNOWN",
	describe_cache: "UNKNOWN",
	create_function: "UNKNOWN",
	revoke: "GRANT",
	show_grants: "SHOW_GRANT",
};
const shown: Partial<Record<ShowQuery["what"], string>> = {
	processlist: "SHOW_PROC_LIST",
	functions: "SHOW_FUNCTIONS",
	alerts: "SHOW_ALERTS",
	tasks: "SHOW_TASKS",
	disks: "SHOW_DISKS",
	storage_policies: "SHOW_STORAGE_POLICIES",
	format_schemas: "SHOW_FORMAT_SCHEMAS",
	access: "SHOW_ACCESS",
	privileges: "SHOW_PRIV",
};
const objectNames: Partial<Record<ShowCreateQuery["object"], string>> = { stream: "TABLE", view: "TABLE", dictionary: "DICT" };
/** Proton has a typing error here. */
const dropped: Partial<Record<DropObjectQuery["object"], string>> = { alert: "DROP_AERLT", task: "DROP_TASK" };

function typeOfStatement(statement: Statement): string {
	const { kind } = statement;
	if (kind === "show") return shown[statement.what] ?? "SHOW_TABLE";
	if (kind === "show_create" || kind === "exists") {
		return `${kind.toUpperCase()}_${objectNames[statement.object] ?? statement.object.toUpperCase()}`;
	}
	if (kind === "show_create_object") return `SHOW_CREATE_${(statement as ShowCreateObjectQuery).object.toUpperCase()}`;
	if (kind === "drop_object") return dropped[statement.object] ?? "UNKNOWN";
	return statementTypes[kind] ?? kind.toUpperCase();
}

/** Says which parts a query has. */
function shapeOf(statement: Statement) {
	const shape = { has_table_join: false, has_union: false, has_subquery: false };
	walk(statement, (node) => {
		if (node.kind === "union" && (node as SelectUnion).queries.length > 1) shape.has_union = true;
		else if (node.kind === "subquery") shape.has_subquery = true;
		else if (node.kind === "table" && "join" in node && node.join) shape.has_table_join = true;
		return undefined;
	});
	return shape;
}

/** The names of what a query groups by, or their aliases. */
function groupsOf({ select, resolved }: PreparedSelect): string[] {
	return (select.groupBy ?? []).flatMap((expression) => {
		const name = columnName(expression);
		if (name === "_tp_time") return [];
		for (const [alias, meant] of resolved.aliases) if (columnName(meant) === name) return [alias];
		return [name];
	});
}

/** The names of all tables that stand in a query. */
function tablesIn(statement: Statement, currentDatabase: string): ReadonlySet<string> {
	const names = new Set<string>();
	walk(statement, (node) => {
		if (node.kind !== "table_expression") return undefined;
		const [name, database = currentDatabase] = (node as TableExpression).table?.parts.toReversed() ?? [];
		if (name !== undefined) names.add(nameOf({ database, name }));
		return undefined;
	});
	return names;
}

/** The columns that a query reads of its tables, but not those that views read of theirs. */
function columnsRead(selects: readonly PreparedSelect[], tables: ReadonlySet<string>): Json[] {
	const found = new Map<string, Json>();
	for (const { table, resolved } of selects) {
		if (!table || !tables.has(nameOf(table.id))) continue;
		const { database, name } = table.id;
		const isView = table.engine === "View" || table.engine === "MaterializedView";
		for (const column of [...resolved.columnsWithAliases, ...resolved.columns.map((read) => read.name)]) {
			const known = table.metadata.columns.get(column);
			if (!known) continue;
			const parts = [database, name, isView, column, known.type.name] as const;
			found.set(JSON.stringify(parts), {
				database: decodeUtf8(database),
				table: decodeUtf8(name),
				is_view: isView,
				column: decodeUtf8(column),
				column_type: decodeUtf8(known.type.name),
			});
		}
	}
	return [...found].sort(([a], [b]) => (a < b ? -1 : 1)).map(([, column]) => column);
}

/** The queries of a union, each with its analysis. */
const isOuter = ({ options }: PreparedSelect): boolean => options.depth === 0;

export async function analyzeQuery(request: RestRequest): Promise<Answer> {
	const { context } = request;
	const payload = await request.payload();
	const problem = checkSchema(schema, payload) ?? (payload.query === "" ? "Empty query" : undefined);
	const refusal = request.refuseIf(problem);
	if (refusal) return refusal;
	const query = textOf(payload.query);
	let statement: Statement;
	try {
		statement = parseStatement(encodeUtf8(query), { ...limits(request), description: "analyzer" });
	} catch (error) {
		if (!(error instanceof DbError) || error.codeName !== "SYNTAX_ERROR") throw error;
		return request.refuse("INCORRECT_QUERY", decodeUtf8(errorMessage(error)));
	}
	const shape = shapeOf(statement);
	const analyzed: PreparedSelect[] = [];
	let interpreter: QueryInterpreter | undefined;
	if (statement.kind === "union") {
		context.storage.set(analyzedKey, analyzed);
		const union = cloneNode(statement);
		prepareStatement(union, context);
		interpreter = await interpretQuery(union, context, { onlyAnalyze: true });
	}
	return {
		status: 200,
		body: {
			original_query: query,
			rewritten_query: query,
			query_type: typeOfStatement(statement),
			has_aggr: interpreter?.hasAggregation ?? false,
			...shape,
			is_streaming: interpreter?.facts.streaming ?? true,
			required_columns: columnsRead(analyzed, tablesIn(statement, context.currentDatabase)),
			group_by_columns: [...new Set(analyzed.filter(isOuter).flatMap(groupsOf))].sort().map(decodeUtf8),
			result_columns: (interpreter?.header ?? []).map(({ name, type }) => ({
				column: decodeUtf8(name),
				column_type: decodeUtf8(type.name),
			})),
		},
	};
}

function limits({ context: { settings } }: RestRequest) {
	return { maxSize: settings.number("max_query_size"), maxDepth: settings.number("max_parser_depth") };
}

export async function formatQuery(request: RestRequest): Promise<Answer> {
	const payload = await request.payload();
	const refusal = request.refuseIf(checkSchema(schema, payload));
	if (refusal) return refusal;
	try {
		const statement = parseStatement(encodeUtf8(textOf(payload.query)), { ...limits(request), description: "sqlformat" });
		return request.done({ query: decodeUtf8(formatNode(statement, { multiline: true })) });
	} catch (error) {
		if (!(error instanceof DbError)) throw error;
		return request.refuse("INCORRECT_QUERY", decodeUtf8(errorMessage(error)));
	}
}
