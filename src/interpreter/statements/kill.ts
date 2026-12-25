import { rightsText } from "../../access/rights.ts";
import { elementOf, type Need, needsOf } from "../../access/statement-rights.ts";
import { Block } from "../../common/block.ts";
import { DbError } from "../../common/errors.ts";
import type { KillQuery } from "../../parser/ast.ts";
import { formatNode, parseStatement } from "../../parser/index.ts";
import { mergeTreesOf } from "../../storage/system/catalog-items.ts";
import { nameOf, type TableId } from "../../storage/table.ts";
import { types } from "../../types/index.ts";
import type { QueryContext } from "../context.ts";
import { registerStatement } from "../execute.ts";
import { waitForEnd } from "../query-life.ts";
import { nothing, rowsOf, runInstead } from "./common.ts";

/** `KILL QUERY` and `KILL MUTATION`. */

/** What the column `kill_status` says. */
type Status = "finished" | "waiting" | "unknown_status";

/** Columns of the system table that has what can be killed. */
const sources: Readonly<Record<KillQuery["object"], readonly [columns: string, table: string]>> = {
	query: ["query_id, user, query", "processes"],
	mutation: ["database, table, mutation_id, command", "mutations"],
	part_move_to_shard: ["database, table, task_name, task_uuid, part_name, to_shard, state", "part_moves_between_shards"],
	transaction: ["tid, tid_hash, elapsed, is_readonly, state", "transactions"],
};

/** The rows of the system table that the condition is true for. */
async function findTargets({ object, where }: KillQuery, context: QueryContext): Promise<Block | undefined> {
	const [columns, table] = sources[object];
	const { header, rows } = await runInstead(`SELECT ${columns} FROM system.${table} WHERE ${formatNode(where)}`, context);
	for await (const chunk of rows!) {
		if (chunk.rows === 0) continue;
		return new Block(
			header.map(({ name, type }, i) => ({ name, type, column: chunk.columns[i]!.full() })),
			chunk.rows,
		);
	}
	return undefined;
}

/** Puts the statuses before the rows. Those without a status are left out. */
function withStatus(targets: Block, statuses: readonly (Status | undefined)[]): Block {
	const rows = [...statuses.keys()].filter((row) => statuses[row] !== undefined);
	const status = { name: "kill_status", type: types.string, column: types.string.columnOf(rows.map((row) => statuses[row]!)) };
	const others = targets.columns.map(({ name, type, column }) => ({
		name,
		type,
		column: type.columnOf(rows.map((row) => column.get(row))),
	}));
	return new Block([status, ...others], rows.length);
}

async function killQueries({ sync, test }: KillQuery, targets: Block, context: QueryContext): Promise<Block> {
	const { queries, access } = context.engine;
	const ids = targets.find("query_id")!.column;
	const users = targets.find("user")!.column;
	const isMine = (row: number) => ids.get(row) === context.queryId && users.get(row) === context.currentUser;
	let refused: number | undefined;
	const mayKill = Array.from({ length: targets.rows }, (_, row): boolean => {
		if (isMine(row)) return false;
		if (!access || users.get(row) === context.currentUser || access.may(context, { rights: "KILL QUERY" })) return true;
		refused = row;
		return false;
	});
	if (refused !== undefined && !mayKill.includes(true)) {
		throw new DbError("ACCESS_DENIED", `User ${context.currentUser} attempts to kill query created by ${users.get(refused)}`);
	}
	const statuses = Array.from({ length: targets.rows }, async (_, row): Promise<Status | undefined> => {
		const id = ids.get(row) as string;
		if (!mayKill[row]) return undefined;
		if (test) return "unknown_status";
		const query = queries.get(id);
		if (!query) return "finished";
		query.abort.abort();
		if (!sync) return "waiting";
		await waitForEnd(id, context);
		return "finished";
	});
	return withStatus(targets, await Promise.all(statuses));
}

/** What it takes to give a table a command that is running there. */
function* needsOfMutation(id: TableId, command: string, context: QueryContext): Generator<Need> {
	yield* needsOf(parseStatement(`ALTER STREAM ${nameOf(id)} ${command}`, { maxDepth: 0 }), context);
}

function killMutations({ test }: KillQuery, targets: Block, context: QueryContext): Block {
	const { catalog, engine } = context;
	const text = (name: string, row: number): string => targets.find(name)!.column.get(row) as string;
	let missing: readonly Need[] | undefined;
	const statuses = Array.from({ length: targets.rows }, (_, row): Status | undefined => {
		if (test) return "unknown_status";
		const id = { database: text("database", row), name: text("table", row) };
		const table = catalog.find(id);
		if (table && engine.access) {
			const needs = [...needsOfMutation(id, text("command", row), context)];
			if (!needs.every((need) => engine.access!.may(context, need))) {
				missing = needs;
				return undefined;
			}
		}
		let status: Status = "finished";
		for (const { mutations, maintenance } of mergeTreesOf(table)) {
			if (!mutations.kill(text("mutation_id", row))) continue;
			maintenance.trigger();
			status = "waiting";
		}
		return status;
	});
	if (missing && statuses.every((status) => status === undefined)) {
		const wanted = missing.map((need) => rightsText(elementOf(need))).join(", ");
		const text = "Not allowed to kill mutation. To execute this query it's necessary to have the grant";
		throw new DbError("ACCESS_DENIED", `${text} ${wanted}`);
	}
	return withStatus(targets, statuses);
}

registerStatement("kill", async (query, context) => {
	const { object, sync } = query;
	if (object === "part_move_to_shard" && sync) throw new DbError("NOT_IMPLEMENTED", "SYNC modifier is not supported for this statement.");
	if (object === "transaction") context.engine.access?.check(context, { rights: "KILL TRANSACTION" });
	const targets = await findTargets(query, context);
	if (!targets) return nothing;
	return rowsOf(object === "query" ? await killQueries(query, targets, context) : killMutations(query, targets, context));
});
