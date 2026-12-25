import { Block } from "../../common/block.ts";
import { DbError } from "../../common/errors.ts";
import type { KillQuery } from "../../parser/ast.ts";
import { formatNode } from "../../parser/index.ts";
import { mergeTreesOf } from "../../storage/system/catalog-items.ts";
import { types } from "../../types/index.ts";
import type { QueryContext } from "../context.ts";
import { registerStatement } from "../execute.ts";
import { waitForEnd } from "../query-life.ts";
import { nothing, rowsOf } from "./common.ts";
import { runInstead } from "./show.ts";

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
	const { queries } = context.engine;
	const ids = targets.find("query_id")!.column;
	const statuses = Array.from({ length: targets.rows }, async (_, row): Promise<Status | undefined> => {
		const id = ids.get(row) as string;
		if (id === context.queryId) return undefined;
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

function killMutations({ test }: KillQuery, targets: Block, { catalog }: QueryContext): Block {
	const text = (name: string, row: number): string => targets.find(name)!.column.get(row) as string;
	const statuses = Array.from({ length: targets.rows }, (_, row): Status => {
		if (test) return "unknown_status";
		const table = catalog.find({ database: text("database", row), name: text("table", row) });
		let status: Status = "finished";
		for (const { mutations, maintenance } of mergeTreesOf(table)) {
			if (!mutations.kill(text("mutation_id", row))) continue;
			maintenance.trigger();
			status = "waiting";
		}
		return status;
	});
	return withStatus(targets, statuses);
}

registerStatement("kill", async (query, context) => {
	const { object, sync } = query;
	if (object === "part_move_to_shard" && sync) throw new DbError("NOT_IMPLEMENTED", "SYNC modifier is not supported for this statement.");
	const targets = await findTargets(query, context);
	if (!targets) return nothing;
	return rowsOf(object === "query" ? await killQueries(query, targets, context) : killMutations(query, targets, context));
});
