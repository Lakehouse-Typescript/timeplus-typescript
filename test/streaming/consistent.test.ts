import assert from "node:assert/strict";
import { test } from "node:test";
import { QueryContext, Session } from "../../src/interpreter/context.ts";
import { interpretQuery } from "../../src/interpreter/query.ts";
import { parseStatement } from "../../src/parser/index.ts";
import { StreamClient } from "../stream/client.ts";

test("which queries come to the same result without a checkpoint", async () => {
	const client = await StreamClient.start();
	const error = await client.run(
		"create stream s (a int32)",
		"create stream t (a int32) ttl to_datetime(_tp_time) + interval 1 day",
		"create stream vk (k int32, a int32) primary key k settings mode = 'versioned_kv'",
		"create view v as select a from s",
		"create view v2 as select l.a from s as l join s as r on l.a = r.a",
	);
	assert.equal(error, "");
	const isConsistent = async (sql: string): Promise<boolean> => {
		const context = new QueryContext(new Session(client.engine, "default"));
		const query = parseStatement(sql);
		assert.equal(query.kind, "union");
		return (await interpretQuery(query as Parameters<typeof interpretQuery>[0], context)).isConsistentWithoutCheckpoint;
	};
	const earliest = "settings seek_to = 'earliest'";
	const yes = [
		"select a from table(s)",
		"select 1",
		`select a from s ${earliest}`,
		"select a from s settings seek_to = '2020-01-01T00:00:00Z'",
		"select a from s where _tp_time > now() - 1h",
		`select sum(a) from s ${earliest}`,
		"select a from vk",
		`select a from v ${earliest}`,
		`select count() from tumble(s, 5s) group by window_start ${earliest}`,
		`select a from (select a from s) ${earliest}`,
		`select a from s ${earliest} union all select a from table(t)`,
		`select l.a from s as l join table(s) as r on l.a = r.a ${earliest}`,
	];
	const no = [
		"select a from s",
		"select a from s settings seek_to = '-1h'",
		`select a from t ${earliest}`,
		`select a from s settings seek_to = 'earliest', enable_backfill_from_historical_store = 0`,
		"select a from v",
		`select a from v2 ${earliest}`,
		`select l.a from s as l join s as r on l.a = r.a ${earliest}`,
		`select a, _tp_delta from vk emit changelog`,
		"select a from (select a from s)",
		`select _tp_append_time from s ${earliest}`,
		`select a from s ${earliest} union all select a from t ${earliest}`,
		"select count() from tumble(v, now(), 5s) group by window_start",
	];
	for (const sql of yes) assert.equal(await isConsistent(sql), true, sql);
	for (const sql of no) assert.equal(await isConsistent(sql), false, sql);
	await client.engine.stop();
});
