import assert from "node:assert/strict";
import { test } from "node:test";
import { StreamClient } from "../stream/client.ts";

test("a scheduled view fills its stream like any other, also after a restart", async () => {
	const client = await StreamClient.start();
	await client.run("create stream s (id int32)", "create stream target (id int32, n int32)");
	assert.equal(await client.run("create scheduled materialized view v into target as select id, 2 as n from s"), "");
	assert.match(
		await client.run("show create v"),
		/^CREATE SCHEDULED MATERIALIZED VIEW default\.v INTO default\.target\\n\(\\n {2}`id` int32,/,
	);
	assert.equal(await client.run("select engine, engine_full, as_select from system.tables where name = 'v'"), "MaterializedView");
	const next = async (id: number): Promise<string> => {
		await client.run(`insert into s (id) values (${id})`);
		return client.run(`select id, n from target where id = ${id} limit 1 settings seek_to = 'earliest'`);
	};
	assert.equal(await next(1), "1\t2");
	const running = "select user, is_initial_query, interface, address, initial_query_id from system.processes where query like '%2 AS n%'";
	assert.equal(await client.run(`${running} and query not like '%processes%'`), "\t0\t1\t::ffff:0.0.0.0");
	assert.equal(await client.run("select total_rows from system.tables where name = 'v'"), "\\N");
	await client.restart();
	assert.equal(await next(3), "3\t2");
	assert.match(await client.run("drop stream s"), /HAVE_DEPENDENT_OBJECTS|because some views depend on it/);
	assert.equal(await client.run("drop view v", "drop stream s"), "");
	await client.engine.stop();
});

test("a view that fills a table without a stream can be read with table() and counts as a stream", async () => {
	const client = await StreamClient.start();
	await client.run("create stream s (id int32)", "create stream m (id int32) engine = MergeTree order by id");
	await client.run("create materialized view v into m as select id from s", "insert into m values (1), (2)");
	assert.equal(await client.run("select * from table(v) order by id"), "1\n2");
	assert.equal(await client.run("describe table(v)"), "id\tint32");
	assert.match(await client.run("detach stream v"), /DETACH STREAM is not supported/);
	assert.match(await client.run("alter stream v delete where 1"), /ALTER STREAM command 'DELETE' is not allowed/);
	assert.match(await client.run("truncate stream v"), /TRUNCATE STREAM is not supported/);
	assert.match(await client.run("select * from table(m)"), /table function can't be applied to MergeTree 'default\.m'/);
	await client.engine.stop();
});
