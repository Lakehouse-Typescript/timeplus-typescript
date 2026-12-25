import type { AccessControl } from "../access/access-control.ts";
import { DbError, toDbError } from "../common/errors.ts";
import type { Statement } from "../parser/ast.ts";
import { now, type QueryContext } from "./context.ts";
import { loggedText } from "./logged-text.ts";

/** Whether a query may run however many there are already: one that shows what runs, or that ends it. */
function isUnlimited(statement: Statement): boolean {
	if (statement.kind === "kill") return true;
	const [select] = statement.kind === "union" ? statement.queries : [];
	const table = select?.kind === "select" ? select.from?.[0] : undefined;
	return table?.kind === "table" && table.table.table?.parts.join(".") === "system.processes";
}

const alreadyRunning = (id: string, more = "") =>
	new DbError("QUERY_WITH_SAME_ID_IS_ALREADY_RUNNING", `Query with id = ${id} is already running${more}`);

/** Returns false if that takes too long. */
async function waitUntil(isDone: () => boolean, { signal }: AbortController, milliseconds: number): Promise<boolean> {
	const end = Date.now() + milliseconds;
	while (!isDone()) {
		if (Date.now() >= end || signal.aborted) return false;
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
	return true;
}

/** Waits until no query has this id any more. Returns false if that takes too long. */
export function waitForEnd(id: string, { engine, abort }: QueryContext, milliseconds = Number.POSITIVE_INFINITY): Promise<boolean> {
	return waitUntil(() => !engine.queries.has(id), abort, milliseconds);
}

/** Those of the queries in the list that read. */
const reading = new WeakSet<QueryContext>();

/** Checks what the configuration of the server allows, which holds for all queries together. */
async function checkServerLimits(statement: Statement, { engine, settings, abort }: QueryContext): Promise<void> {
	const { queries, serverSettings } = engine;
	const most = Number(serverSettings?.get("max_concurrent_queries") ?? 0);
	if (most > 0 && queries.size >= most) {
		const wait = settings.number("queue_max_wait_ms");
		if (wait > 0) engine.log("warning", "ProcessList", `Too many simultaneous queries, will wait ${wait} ms.`);
		const isFree = await waitUntil(() => queries.size < most, abort, wait);
		if (!isFree) throw new DbError("TOO_MANY_SIMULTANEOUS_QUERIES", `Too many simultaneous queries. Maximum: ${most}`);
	}
	const mostSelects = Number(serverSettings?.get("max_concurrent_select_queries") ?? 0);
	if (mostSelects === 0 || statement.kind !== "union" || queries.size < mostSelects) return;
	const selects = [...queries.values()].filter((query) => reading.has(query)).length;
	if (selects < mostSelects) return;
	const message = `Too many simultaneous select queries. Maximum: ${mostSelects}, current: ${selects}`;
	throw new DbError("TOO_MANY_SIMULTANEOUS_QUERIES", message);
}

async function checkPlace(statement: Statement, context: QueryContext): Promise<void> {
	const { engine, settings, queryId, currentUser } = context;
	const { queries } = engine;
	if (!isUnlimited(statement)) {
		await checkServerLimits(statement, context);
		const most = settings.number("max_concurrent_queries_for_all_users");
		if (most > 0 && queries.size >= most) {
			const message = `Too many simultaneous queries for all users. Current: ${queries.size}, maximum: ${most}`;
			throw new DbError("TOO_MANY_SIMULTANEOUS_QUERIES", message);
		}
		const mostOfUser = settings.number("max_concurrent_queries_for_user");
		const ofUser = [...queries.values()].filter((query) => query.currentUser === currentUser).length;
		if (mostOfUser > 0 && ofUser >= mostOfUser) {
			const message = `Too many simultaneous queries for user ${currentUser}. Current: ${ofUser}, maximum: ${mostOfUser}`;
			throw new DbError("TOO_MANY_SIMULTANEOUS_QUERIES", message);
		}
	}
	const running = queries.get(queryId);
	if (!running) return;
	if (running.currentUser !== currentUser) throw alreadyRunning(queryId, ` by user ${running.currentUser}`);
	if (!settings.bool("replace_running_query")) throw alreadyRunning(queryId, ".");
	running.abort.abort();
	const ended = await waitForEnd(queryId, context, settings.number("replace_running_query_max_wait_ms"));
	if (!ended) throw alreadyRunning(queryId, " and can't be stopped");
}

const overflows: ReadonlySet<string> = new Set([
	"TOO_MANY_ROWS",
	"TOO_MANY_BYTES",
	"TOO_MANY_ROWS_OR_BYTES",
	"SET_SIZE_LIMIT_EXCEEDED",
	"TIMEOUT_EXCEEDED",
]);

/** Every query that fails counts for the quota, also one that does not get as far as to have a user. */
function countError(access: AccessControl, context: QueryContext): void {
	try {
		(context.quota ?? access.quotaOf(context))?.countError();
	} catch {
		// A user that is gone has no quota.
	}
}

/** Follows a query: it is in the list of those that run until it ends, and then it is counted what it did. */
export class QueryLife {
	readonly #context: QueryContext;
	#kind: Statement["kind"] | undefined;
	#hasEnded = false;
	/** It has its place in the list, which not all statements want. */
	#isListed = false;

	/** Without a statement if the text of the query is wrong. */
	constructor(context: QueryContext, statement?: Statement) {
		this.#context = context;
		context.begin();
		context.loggedText = statement ? loggedText(statement, context) : context.text;
		if (statement) context.record = context.engine.queryLog?.follow(statement, context);
	}

	/** Puts the query into the list. */
	async start(statement: Statement): Promise<void> {
		this.#kind = statement.kind;
		if (statement.kind === "insert" || (statement.kind === "show" && statement.what === "processlist")) return;
		await checkPlace(statement, this.#context);
		this.#isListed = true;
		this.#context.engine.queries.set(this.#context.queryId, this.#context);
		if (statement.kind === "union") reading.add(this.#context);
	}

	/** The query is planned, and gives rows from now on if it has any. */
	started(): void {
		this.#context.record?.start();
	}

	/** Only the first call counts. */
	end(error?: unknown): void {
		if (this.#hasEnded) return;
		this.#hasEnded = true;
		this.#context.finish(error);
		const { engine, queryId, counters, progress, queryStart } = this.#context;
		if (engine.queries.get(queryId) === this.#context) engine.queries.delete(queryId);
		counters.add("SelectedRows", progress.readRows);
		counters.add("SelectedBytes", progress.readBytes);
		counters.add("InsertedRows", progress.writtenRows);
		counters.add("InsertedBytes", progress.writtenBytes);
		const microseconds = Math.round(Number(now() - queryStart) / 1000);
		counters.add("QueryTimeMicroseconds", microseconds);
		if (this.#kind === "union") counters.add("SelectQueryTimeMicroseconds", microseconds);
		this.#context.record?.end(error, this.#isListed);
		if (error === undefined) return;
		const known = toDbError(error);
		engine.errors.add(known);
		if (overflows.has(known.codeName)) counters.add("OverflowThrow");
		counters.add("FailedQuery");
		if (engine.access) countError(engine.access, this.#context);
		if (this.#kind === "union") counters.add("FailedSelectQuery");
		else if (this.#kind === "insert") counters.add("FailedInsertQuery");
	}
}
