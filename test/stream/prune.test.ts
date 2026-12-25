import assert from "node:assert/strict";
import { test } from "node:test";
import { StreamClient } from "./client.ts";

test("conditions tell which shards have to be read", async () => {
	const client = await StreamClient.start();
	await client.run(
		"create stream a (id int32, v int32) settings shards = 3, sharding_expr = 'to_int(id)'",
		"create stream b (id uint16, s string) settings shards = 8, sharding_expr = 'city_hash64((id, s))'",
	);
	await client.fill("a", "insert into a (id, v) select number, number from numbers(50)");
	await client.fill("b", "insert into b (id, s) select number % 4, concat('s', to_string(number)) from numbers(200)");
	const shards = (query: string, settings = "") =>
		client.run(
			`select count() from (explain pipeline select count() from table(${query} settings optimize_skip_unused_shards = 1${settings})
			where explain like '%MergeTreeSelect%'`,
		);
	const subqueries = ", optimize_skip_unused_shards_with_subqueries = 1";
	assert.equal(await shards("a) where id = 1"), "1");
	assert.equal(await shards("a) where id = 1 and id = 2"), "0");
	assert.equal(await shards("a) where id in (1, 2) and id in (2, 3)"), "1");
	assert.equal(await shards("a) where id in (1 + 1, 5)"), "3");
	assert.equal(await shards("a) where id in (select 1)"), "3");
	assert.equal(await shards("a) where id in (select 1)", subqueries), "1");
	assert.equal(await shards("a) where id in (select 1 where 0)", subqueries), "0");
	assert.equal(await shards("a) where if(v = 10, 1, id in (select 1 where 0))", subqueries), "3");
	assert.equal(await shards("a) where id in (select 1 union all select 2)", `${subqueries}, optimize_skip_unused_shards_limit = 1`), "3");
	assert.equal(await shards("b) where (id, s) in ((1, 's1'), (1, 's5'))"), "2");
	assert.equal(await shards("b) where (id, s) in ((1, 's1'), (1, 's1'))", ", optimize_skip_unused_shards_limit = 1"), "1");
	await client.engine.stop();
});
