import type { Block, Header } from "../common/block.ts";
import { DbError } from "../common/errors.ts";
import type { SelectUnion, SettingChange, Statement, SubscriptionQuery } from "../parser/ast.ts";
import { checkTreeLimits, parseQueryPipe, parseStatement } from "../parser/index.ts";
import { Chunk } from "../processors/chunk.ts";
import { PlanRun } from "../processors/run.ts";
import type { QueryContext } from "./context.ts";
import { fetchTables } from "./fetch-tables.ts";
import { isParameterizedView, parseParameter } from "./parameters.ts";
import { interpretQuery } from "./query.ts";
import { QueryLife } from "./query-life.ts";
import { checkExecMode, keepStates } from "./resumable.ts";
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

	/** Counts the rows for the query, as read and as its result, and for the quota of the user. */
	countFor({ progress, quota }: QueryContext): void {
		for (const chunk of this.#chunks) {
			progress.readRows += chunk.rows;
			progress.readBytes += chunk.byteSize;
			progress.resultRows += chunk.rows;
			progress.resultBytes += chunk.byteSize;
			quota?.useResult(chunk);
		}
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

/** Applies the settings of a statement, and does with its tree what comes before anything else. */
export function prepareStatement(statement: Statement, context: QueryContext): void {
	const { settings } = context;
	if (settings.string("query_mode") === "snapshot") settings.set("query_mode", statement.kind === "create" ? "stream" : "table");
	applySettingsOf(statement, context);
	if (context.isRecovery) settings.set("exec_mode", "recover");
	else if (statement.kind === "union" && statement.executeMode && settings.string("exec_mode") === "normal") {
		settings.set("exec_mode", statement.executeMode);
	}
	if (context.parameters.size > 0 && !makesParameterizedView(statement)) {
		replaceQueryParameters(statement, context.parameters, parseParameter);
	}
	if (settings.bool("enable_global_with_statement")) applyWithGlobal(statement);
	separateIntersectExcept(statement);
	normalizeUnions(statement, settings.string("union_default_mode"));
	applyTimeRange(statement, context);
	checkTreeLimits(statement, settings.number("max_ast_depth"), settings.number("max_ast_elements"));
}

/** Statements that do not count for quotas themselves. If they run a query to answer, that counts. */
const freeStatements: ReadonlySet<Statement["kind"]> = new Set([
	"show",
	"show_grants",
	"show_access_entities",
	"show_create_access_entity",
	"create_quota",
]);

async function run(statement: Statement, context: QueryContext, life: QueryLife | undefined): Promise<QueryResult> {
	const { counters } = context;
	const isRead = statement.kind === "union";
	prepareStatement(statement, context);
	await life?.start(statement);
	const { access } = context.engine;
	if (access && life) context.origin = access.originOf(context);
	if (access && (life || (isRead && !context.internal)) && !freeStatements.has(statement.kind)) {
		const quota = access.quotaOf(context);
		context.root.quota = quota;
		if (statement.kind === "insert") quota?.check("written_bytes");
		// Those that read count once it is known what they read.
		if (!isRead) quota?.start(statement.kind);
	}
	access?.checkStatement(statement, context);
	await fetchTables(statement, context);
	const runner = runners.get(statement.kind);
	if (!runner) throw new DbError("NOT_IMPLEMENTED", `Statement ${statement.kind} is not supported`);
	counters.add("Query");
	if (statement.kind === "insert") counters.add("InsertQuery");
	const { output } = statement as { output?: { format?: string } };
	return { statement, format: output?.format, ...(await runner(statement, context)) };
}

/** Runs a statement that was parsed already. The tree is changed. */
export async function executeStatement(statement: Statement, context: QueryContext): Promise<QueryResult> {
	const life = context.internal || context.depth > 0 ? undefined : new QueryLife(context, statement);
	// It is a part of another query, which ends later.
	if (!life && context.hasBegun) return run(statement, context, undefined);
	context.begin();
	const end = (error?: unknown): void => (life ? life.end(error) : context.finish(error));
	try {
		const result = await run(statement, context, life);
		life?.started();
		const { rows, insert } = result;
		if (life && rows instanceof StaticRows) rows.countFor(context);
		if (rows instanceof PlanRun) rows.onEnd = end;
		else if (insert) insert.onEnd = end;
		else end();
		return result;
	} catch (error) {
		end(error);
		throw error;
	}
}

function subscriptionId({ kind, id }: SubscriptionQuery): string {
	if (id.kind === "literal" && id.value.type === "string") return id.value.value;
	const [what, example] = kind === "recover" ? ["Recovery", "RECOVER FROM"] : ["Unsubscribe", "UNSUBSCRIBE TO"];
	throw new DbError("SYNTAX_ERROR", `${what} query requires a string query ID, for example, ${example} 'my-query-id'`);
}

/** Runs a query given as a byte string. */
export async function executeQuery(sql: string, context: QueryContext): Promise<QueryResult> {
	context.text = sql;
	const { settings, internal } = context;
	const parse = settings.bool("enable_query_pipe") ? parseQueryPipe : parseStatement;
	const options = {
		maxSize: internal ? 0 : settings.number("max_query_size"),
		maxDepth: settings.number("max_parser_depth"),
		allowSettingsAfterFormat: settings.bool("allow_settings_after_format_in_insert"),
		clickhouseCompatible: settings.bool("is_clickhouse_compatible"),
	};
	let statement: Statement;
	try {
		statement = parse(sql, options);
		if (statement.kind === "recover") {
			const id = subscriptionId(statement);
			context.recover(id, context.engine.checkpoints.savedQuery(id));
			statement = parse(context.text, options);
		}
	} catch (error) {
		if (!internal) new QueryLife(context).end(error);
		throw error;
	}
	return executeStatement(statement, context);
}

registerStatement("union", async (query, context) => {
	const interpreter = await interpretQuery(query, context, context.stage && { stage: context.stage });
	const { root } = context;
	if (interpreter.ignoresQuota) root.quota = undefined;
	root.quota?.start("union");
	const { streaming } = interpreter.facts;
	if (context.depth === 0 && !context.internal && !context.settings.bool("is_internal")) {
		context.counters.add("SelectQuery");
		context.counters.add(streaming ? "StreamingSelectQuery" : "HistoricalSelectQuery");
	}
	checkExecMode(streaming, context);
	const rows = await startPlan(await interpreter.plan(), context, true);
	keepStates(rows, context);
	return { header: rows.header, rows };
});

registerStatement("unsubscribe", async (query, { engine }) => {
	const id = subscriptionId(query);
	if (id !== "") engine.checkpoints.remove(id);
	return { header: [] };
});
