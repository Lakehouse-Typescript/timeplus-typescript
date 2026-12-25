import type { Block, Header } from "../common/block.ts";
import { DbError } from "../common/errors.ts";
import type { SelectUnion, SettingChange, Statement } from "../parser/ast.ts";
import { checkTreeLimits, parseQueryPipe, parseStatement } from "../parser/index.ts";
import { Chunk } from "../processors/chunk.ts";
import { PlanRun } from "../processors/run.ts";
import type { QueryContext } from "./context.ts";
import { isParameterizedView, parseParameter } from "./parameters.ts";
import { interpretQuery } from "./query.ts";
import { QueryLife } from "./query-life.ts";
import { applyWithGlobal, normalizeUnions, replaceQueryParameters, separateIntersectExcept } from "./rewrite/index.ts";
import { startPlan } from "./run-query.ts";
import { applySettings } from "./setting-changes.ts";
import type { RunningInsert } from "./statements/insert.ts";
import { applyTimeRange } from "./time-range.ts";

/** What a statement gives back. */
export interface QueryResult {
	readonly statement: Statement;
	/** Columns of the rows; empty if the statement gives no rows. */
	readonly header: Header;
	/** Rows as they come. Whoever gets them must read to the end or close them. */
	readonly rows?: PlanRun | StaticRows;
	/** `FORMAT` of the statement. */
	readonly format?: string | undefined;
	/** An `INSERT` that did not have its rows with it. Whoever gets it has to bring them and to finish it. */
	readonly insert?: RunningInsert | undefined;
}

/** Rows that are there already, in the form of a running query. */
export class StaticRows implements AsyncIterable<Chunk> {
	readonly header: Header;
	readonly #chunks: readonly Chunk[];

	constructor(header: Header, chunks: readonly Chunk[]) {
		this.header = header;
		this.#chunks = chunks;
	}

	static of(block: Block): StaticRows {
		return new StaticRows(
			block.header.map(({ name, type }) => ({ name, type })),
			block.rows > 0
				? [
						new Chunk(
							block.columns.map(({ column }) => column),
							block.rows,
						),
					]
				: [],
		);
	}

	totals(): undefined {
		return undefined;
	}

	extremes(): undefined {
		return undefined;
	}

	get rowsBeforeLimit(): undefined {
		return undefined;
	}

	close(): void {}

	async *[Symbol.asyncIterator](): AsyncGenerator<Chunk, void> {
		yield* this.#chunks;
	}
}

type StatementOf<Kind, S = Statement> = S extends { kind: infer Own } ? (Kind extends Own ? S : never) : never;

/** Carries out one kind of statement. */
export type StatementRunner<Kind extends Statement["kind"] = Statement["kind"]> = (
	statement: StatementOf<Kind>,
	context: QueryContext,
) => Promise<Omit<QueryResult, "statement">>;

const runners = new Map<Statement["kind"], StatementRunner>();

export function registerStatement<Kind extends Statement["kind"]>(kind: Kind, runner: StatementRunner<Kind>): void {
	runners.set(kind, runner as unknown as StatementRunner);
}

const settingsOfUnion = ({ queries }: SelectUnion): SettingChange[] | undefined => {
	const last = queries.at(-1);
	return last?.kind === "select" ? last.settings : undefined;
};

/** Settings that a statement brings along are in force before anything else is done with it. Inner ones win. */
export function applySettingsOf(statement: Statement, context: QueryContext): void {
	const { output } = statement as { output?: { settings?: SettingChange[] } };
	applySettings(output?.settings, context);
	switch (statement.kind) {
		case "union":
			applySettings(settingsOfUnion(statement), context);
			break;
		case "create":
			if (statement.select) applySettings(settingsOfUnion(statement.select), context);
			break;
		case "explain":
			applySettings(
				statement.settings?.filter(({ name }) => context.settings.has(name)),
				context,
			);
			if (statement.query) applySettingsOf(statement.query, context);
			break;
		case "insert":
			applySettings(statement.settings, context);
	}
}

/** A view keeps its `{name:type}`: they get their values where it is used. */
function makesParameterizedView(statement: Statement): boolean {
	const query = statement.kind === "explain" ? statement.query : statement;
	return query?.kind === "create" && isParameterizedView(query);
}

async function run(statement: Statement, context: QueryContext, life: QueryLife | undefined): Promise<QueryResult> {
	const { settings, counters } = context;
	if (settings.string("query_mode") === "snapshot") settings.set("query_mode", statement.kind === "create" ? "stream" : "table");
	applySettingsOf(statement, context);
	if (context.parameters.size > 0 && !makesParameterizedView(statement)) {
		replaceQueryParameters(statement, context.parameters, parseParameter);
	}
	if (settings.bool("enable_global_with_statement")) applyWithGlobal(statement);
	separateIntersectExcept(statement);
	normalizeUnions(statement, settings.string("union_default_mode"));
	applyTimeRange(statement, context);
	checkTreeLimits(statement, settings.number("max_ast_depth"), settings.number("max_ast_elements"));
	await life?.start(statement);
	const runner = runners.get(statement.kind);
	if (!runner) throw new DbError("NOT_IMPLEMENTED", `Statement ${statement.kind} is not supported`);
	counters.add("Query");
	if (statement.kind === "union") counters.add("SelectQuery");
	else if (statement.kind === "insert") counters.add("InsertQuery");
	const { output } = statement as { output?: { format?: string } };
	return { statement, format: output?.format, ...(await runner(statement, context)) };
}

/** Runs a statement that was parsed already. The tree is changed. */
export async function executeStatement(statement: Statement, context: QueryContext): Promise<QueryResult> {
	const life = context.internal || context.depth > 0 ? undefined : new QueryLife(context);
	if (!life) return run(statement, context, undefined);
	try {
		const result = await run(statement, context, life);
		const { rows, insert } = result;
		const end = (error?: unknown): void => life.end(error);
		if (rows instanceof PlanRun) rows.onEnd = end;
		else if (insert) insert.onEnd = end;
		else life.end();
		return result;
	} catch (error) {
		life.end(error);
		throw error;
	}
}

/** Runs a query given as a byte string. */
export async function executeQuery(sql: string, context: QueryContext): Promise<QueryResult> {
	context.text = sql;
	const { settings, internal } = context;
	const parse = settings.bool("enable_query_pipe") ? parseQueryPipe : parseStatement;
	let statement: Statement;
	try {
		statement = parse(sql, {
			maxSize: internal ? 0 : settings.number("max_query_size"),
			maxDepth: settings.number("max_parser_depth"),
			allowSettingsAfterFormat: settings.bool("allow_settings_after_format_in_insert"),
			clickhouseCompatible: settings.bool("is_clickhouse_compatible"),
		});
	} catch (error) {
		if (!internal) new QueryLife(context).end(error);
		throw error;
	}
	return executeStatement(statement, context);
}

registerStatement("union", async (query, context) => {
	const interpreter = await interpretQuery(query, context);
	context.counters.add(interpreter.facts.streaming ? "StreamingSelectQuery" : "HistoricalSelectQuery");
	const rows = await startPlan(await interpreter.plan(), context, true);
	return { header: rows.header, rows };
});
