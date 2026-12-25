import assert from "node:assert/strict";
import { test } from "node:test";
import { StreamClient } from "../stream/client.ts";
import { LiveQuery } from "./live.ts";

/** Subscriptions, with the rows that they give before and after the engine has started again. */
const subscriptions: readonly (readonly [sql: string, before: string, after: string])[] = [
	["select a.t, b.t from a join b on a.k = b.k", "a1 b1, a3 b2, a4 b1", "a1 b3, a4 b3, a2 b4, a5 b1, a5 b3, a6 b4, a7 b2"],
	[
		"select a.t, b.t from a left join b on a.k = b.k settings default_hash_join='hybrid'",
		"a1 '', a2 '', a1 b1, a3 b2, a4 b1",
		"a1 b3, a4 b3, a2 b4, a5 b1, a5 b3, a6 b4, a7 b2",
	],
	[
		"select a.t, b.t from a full latest join b on a.k = b.k",
		"a1 '', a2 '', a1 b1, '' b2, a3 b2, a4 b1",
		"a4 b3, a2 b4, a5 b3, a6 b4, a7 b2",
	],
	["select a.t, b.t from a left asof join b on a.k = b.k and a.id >= b.id", "a1 '', a2 '', a3 b2, a4 b1", "a5 b3, a6 b4, a7 ''"],
	[
		"select a.t, b.t from a left join b on a.k = b.k and date_diff_within(1m, a._tp_time, b._tp_time)",
		"a1 '', a2 '', a1 b1, a3 b2, a4 b1",
		"a1 b3, a4 b3, a2 b4, a5 b1, a5 b3, a6 b4, a7 b2",
	],
	[
		"select a.t, b.t from a join b on a.k = b.k settings join_algorithm='parallel_hash', max_threads=1",
		"a1 b1, a3 b2, a4 b1",
		"a1 b3, a4 b3, a2 b4, a5 b1, a5 b3, a6 b4, a7 b2",
	],
	[
		"select a.t, b.t, _tp_delta from va as a full join vb as b on a.k = b.k emit changelog",
		"a1 '' 1, a2 '' 1, a1 '' -1, a1 b1 1, '' b2 1, a1 b1 -1, '' b2 -1, a3 b2 1, a4 b1 1",
		"a4 b1 -1, a2 '' -1, a4 b3 1, a2 b4 1, a4 b3 -1, a5 b3 1, a6 b4 1, a7 b2 1",
	],
	["select a.t, b.t from a left join vb as b on a.k = b.k", "a1 '', a2 '', a3 b2, a4 b1", "a5 b3, a6 b4, a7 b2"],
];

test("a join knows its rows after a restart", async () => {
	const client = await StreamClient.start();
	for (const name of ["a", "b"]) {
		assert.equal(await client.run(`create stream ${name} (id int32, k int32, t string)`), "");
		assert.equal(await client.run(`create stream v${name} (id int32, k int32, t string) primary key id settings mode='versioned_kv'`), "");
	}
	const start = async (sqlOf: (index: number) => string): Promise<LiveQuery[]> => {
		const live: LiveQuery[] = [];
		for (const i of subscriptions.keys()) live.push(await LiveQuery.start(client, sqlOf(i), `q${i}`));
		await LiveQuery.settle(live, 200);
		return live;
	};
	const insert = async (live: readonly LiveQuery[], name: string, values: string): Promise<void> => {
		for (const stream of [name, `v${name}`]) assert.equal(await client.run(`insert into ${stream} (id, k, t) values ${values}`), "");
		await LiveQuery.settle(live, 80);
	};
	let live = await start((i) => {
		const [sql] = subscriptions[i]!;
		return `subscribe to ${sql}${sql.includes("settings") ? "," : " settings"} checkpoint_interval=1`;
	});
	await insert(live, "a", "(1, 1, 'a1'), (2, 2, 'a2')");
	await insert(live, "b", "(1, 1, 'b1'), (2, 3, 'b2')");
	await insert(live, "a", "(3, 3, 'a3'), (1, 1, 'a4')");
	assert.deepEqual(
		live.map(({ text }) => text),
		subscriptions.map(([, before]) => before),
	);
	// Until there is a checkpoint with all rows.
	await LiveQuery.settle(live, 2500);
	await client.restart();

	live = await start((i) => `recover from 'q${i}'`);
	await insert(live, "b", "(3, 1, 'b3'), (1, 2, 'b4')");
	await insert(live, "a", "(4, 1, 'a5'), (5, 2, 'a6'), (1, 3, 'a7')");
	assert.deepEqual(
		live.map(({ text }) => text),
		subscriptions.map(([, , after]) => after),
	);
	for (const query of live) await query.stop();
	await client.engine.stop();
});
