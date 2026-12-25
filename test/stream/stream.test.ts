import assert from "node:assert/strict";
import { test } from "node:test";
import { encodeUtf8 } from "../../src/common/bstr.ts";
import { QueryContext, Session } from "../../src/interpreter/context.ts";
import { executeQuery } from "../../src/interpreter/execute.ts";
import { StreamClient } from "./client.ts";

const lines = (...rows: readonly string[]): string => rows.join("\n");
const fromLog = "seek_to = 'earliest', enable_backfill_from_historical_store = 0";

test("rows are in the log at once and in the parts later", async () => {
	const client = await StreamClient.start();
	await client.run("create stream s (a int32, b string)", "insert into s (a, b) values (1, 'x'), (2, 'y')");
	assert.equal(await client.run("select a from table(s)"), "");
	assert.equal(await client.run(`select a, b, _tp_sn from s limit 2 settings ${fromLog}`), lines("1\tx\t1", "2\ty\t1"));
	await client.stream("s").flush();
	assert.equal(await client.run("select a, b, _tp_sn from table(s)"), lines("1\tx\t1", "2\ty\t1"));
	await client.engine.stop();
});

test("a query without an end sees old rows first and then new ones, each once", async () => {
	const client = await StreamClient.start();
	await client.run("create stream s (a int32)");
	await client.fill("s", "insert into s (a) values (1)", "insert into s (a) values (2)");
	await client.run("insert into s (a) values (3)");
	const live = client.run("select a, _tp_sn from s limit 5 settings seek_to = 'earliest'");
	const fresh = client.run("select a from s limit 2");
	await new Promise((resolve) => setTimeout(resolve, 20));
	await client.run("insert into s (a) values (4)", "insert into s (a) values (5)");
	assert.equal(await live, lines("1\t1", "2\t2", "3\t3", "4\t4", "5\t5"));
	assert.equal(await fresh, lines("4", "5"));
	await client.engine.stop();
});

test("seek_to can be a number or a time", async () => {
	const client = await StreamClient.start();
	await client.run("create stream s (a int32)");
	for (let a = 1; a <= 4; a++) await client.run(`insert into s (a) values (${a})`);
	assert.equal(await client.run("select a from s limit 2 settings seek_to = '3'"), lines("3", "4"));
	assert.equal(await client.run("select a from s limit 4 settings seek_to = '-1h'"), lines("1", "2", "3", "4"));
	assert.match(await client.run("select a from s limit 1 settings seek_to = '1,2'"), /^Code: 36\. .*Invalid seek to/);
	await client.engine.stop();
});

test("rows that were only in the log are there after a restart, and numbers go on", async () => {
	const client = await StreamClient.start();
	await client.run("create stream s (a int32)", "insert into s (a) values (1)");
	await client.restart();
	assert.equal(await client.run("select a, _tp_sn from table(s)"), "1\t1");
	await client.fill("s", "insert into s (a) values (2)");
	assert.equal(await client.run("select a, _tp_sn from table(s) order by a"), lines("1\t1", "2\t2"));
	await client.engine.stop();
});

test("a part that is gone is written again from the log", async () => {
	const client = await StreamClient.start();
	await client.run("create stream s (a int32) partition by a % 2");
	await client.fill("s", "insert into s (a) values (1), (2)", "insert into s (a) values (3), (4)", "insert into s (a) values (5), (6)");
	const { dataPath } = client.stream("s");
	await client.restart((files) => {
		const parts = files.list(`${dataPath}/0`).filter((name) => /^[01]_/.test(name));
		assert.equal(parts.length, 6);
		files.remove(`${dataPath}/0/1_${parts.filter((name) => name.startsWith("1_"))[1]!.slice(2)}`);
		files.remove(`${dataPath}/0/committed_sn.txt`);
	});
	assert.equal(await client.run("select a, _tp_sn from table(s) order by a"), lines("1\t1", "2\t1", "3\t2", "4\t2", "5\t3", "6\t3"));
	await client.engine.stop();
});

test("old records can be read after columns were added and renamed", async () => {
	const client = await StreamClient.start();
	await client.run(
		"create stream s (a int32, b string)",
		"insert into s (a, b) values (1, 'x')",
		"alter stream s add column c int32 default a + 10",
		"alter stream s rename column b to name",
		"insert into s (a, name) values (2, 'y')",
	);
	await client.stream("s").flush();
	assert.equal(await client.run("select a, name, c from table(s) order by a"), lines("1\tx\t11", "2\ty\t12"));
	await client.restart();
	assert.equal(
		await client.run(`select a, name, c, _tp_schema_version from s limit 2 settings ${fromLog}`),
		lines("1\tx\t0\t1", "2\ty\t12\t3"),
	);
	await client.engine.stop();
});

test("statements that change rows leave alone what comes after them", async () => {
	const client = await StreamClient.start();
	await client.run("create stream s (a int32, b string)", "insert into s (a, b) values (1, 'x'), (2, 'x')");
	await client.run("alter stream s update b = 'z' where 1 settings mutations_sync = 0", "insert into s (a, b) values (3, 'x')");
	await client.stream("s").flush();
	assert.equal(await client.run("select a, b from table(s) order by a"), lines("1\tz", "2\tz", "3\tx"));
	await client.run("delete from s where a = 2 settings mutations_sync = 1");
	assert.equal(await client.run("select a from table(s) order by a"), lines("1", "3"));
	assert.equal(await client.run("select count() from table(s)"), "2");
	await client.run("optimize stream s final");
	assert.equal(await client.run("select a from table(s) order by a"), lines("1", "3"));
	await client.run("truncate stream s", "insert into s (a) values (4)");
	await client.stream("s").flush();
	assert.equal(await client.run("select a, _tp_sn from table(s)"), "4\t7");
	await client.restart();
	assert.equal(await client.run("select a, _tp_sn from table(s)"), "4\t7");
	await client.engine.stop();
});

test("rows go to the shard of their key", async () => {
	const client = await StreamClient.start();
	await client.run("create stream s (a int32) settings shards = 3, sharding_expr = 'to_int32(a)'");
	await client.fill("s", "insert into s (a) select number from numbers(7)");
	assert.equal(
		await client.run("select _tp_shard, count(), sum(a) from table(s) group by _tp_shard order by _tp_shard"),
		lines("0\t3\t9", "1\t2\t5", "2\t2\t7"),
	);
	assert.equal(await client.run("select a from table(s) order by a settings shards = '1'"), lines("1", "4"));
	assert.equal(await client.run("select a from s where a = 4 limit 1 settings seek_to = 'earliest'"), "4");
	assert.match(await client.run("explain select a from s where a = 4"), /^Expression/);
	assert.match(await client.run("explain select a from s"), /^Union/);
	await client.engine.stop();
});

test("only the newest row of each key is left", async () => {
	const client = await StreamClient.start();
	await client.run("create stream k (a int32, b string) primary key a settings mode = 'versioned_kv'");
	await client.fill("k", "insert into k (a, b) values (1, 'x'), (2, 'y')", "insert into k (a, b) values (2, 'new'), (3, 'z')");
	assert.equal(await client.run("select a, b from table(k)"), lines("1\tx", "2\tnew", "3\tz"));
	assert.equal(await client.run("select b from k limit 3"), lines("x", "new", "z"));
	assert.equal(await client.run("select count() from table(k) settings compact_kv_stream = 0"), "4");
	await client.engine.stop();
});

test("rows of a changelog take others back", async () => {
	const client = await StreamClient.start();
	await client.run("create stream c (a int32, b string) primary key a settings mode = 'changelog_kv'");
	await client.fill(
		"c",
		"insert into c (a, b, _tp_delta) values (1, 'x', 1), (2, 'y', 1)",
		"insert into c (a, b, _tp_delta) values (1, 'x', -1), (1, 'z', 1)",
	);
	assert.equal(await client.run("select a, b, _tp_delta from table(c)"), lines("1\tz\t1", "2\ty\t1"));
	await client.engine.stop();
});

test("a record with an idempotent key that was seen is left out, after a restart too", async () => {
	const client = await StreamClient.start();
	await client.run("create stream s (a int32)");
	const insert = (a: number, key: string): string => `insert into s (a) settings idempotent_id = '${key}' values (${a})`;
	await client.fill("s", insert(1, "one"), insert(2, "one"), insert(3, "two"));
	assert.equal(await client.run("select a from table(s) order by a"), lines("1", "3"));
	await client.restart();
	await client.fill("s", insert(4, "two"), insert(5, "three"));
	assert.equal(await client.run("select a from table(s) order by a"), lines("1", "3", "5"));
	await client.engine.stop();
});

test("streams in memory and streams without parts keep their rows in the log", async () => {
	const client = await StreamClient.start();
	for (const kind of ["memory", "streaming"]) {
		await client.run(`create stream ${kind} (a int32) settings storage_type = '${kind}'`, `insert into ${kind} (a) values (1), (2)`);
		assert.equal(await client.run(`select a from ${kind} limit 2 settings seek_to = 'earliest'`), lines("1", "2"));
		assert.equal(await client.run(`select a from table(${kind})`), "");
	}
	await client.restart();
	await client.run("insert into memory (a) values (3)");
	assert.equal(await client.run("select a, _tp_sn from memory limit 1 settings seek_to = 'earliest'"), "3\t1");
	assert.equal(await client.run("select a from streaming limit 2 settings seek_to = 'earliest'"), lines("1", "2"));
	await client.engine.stop();
});

test("nothing is left of a stream that was dropped, and queries that read it end", async () => {
	const client = await StreamClient.start();
	await client.run("create stream s (a int32)");
	await client.fill("s", "insert into s (a) values (1)");
	const { dataPath } = client.stream("s");
	const live = client.run("select a from s");
	await new Promise((resolve) => setTimeout(resolve, 20));
	await client.run("drop stream s");
	assert.equal(await live, "");
	assert.equal(client.files.exists(dataPath), false);
	assert.deepEqual(client.files.list("nativelog/default"), []);
	await client.engine.stop();
});

test("a stream of an Ordinary database is there after a restart", async () => {
	const client = await StreamClient.start();
	assert.match(await client.run("CREATE DATABASE o ENGINE = Ordinary"), /Ordinary database engine is deprecated/);
	await client.run("ATTACH DATABASE o ENGINE = Ordinary", "CREATE STREAM o.s (a int32)");
	await client.run("INSERT INTO o.s (a) VALUES (1)");
	await client.restart();
	await client.run("INSERT INTO o.s (a) VALUES (2)");
	const query = "SELECT count(), max(_tp_sn) FROM table(o.s)";
	for (let i = 0; i < 100 && (await client.run(query)) !== "2\t2"; i++) await new Promise((resolve) => setTimeout(resolve, 20));
	assert.equal(await client.run(query), "2\t2");
	assert.match(await client.run("RENAME STREAM o.s TO o.t"), /cannot be renamed/);
	await client.engine.stop();
});

test("a query that waits for rows ends when it is closed", async () => {
	const client = await StreamClient.start();
	await client.run("create stream s (a int32)");
	const { rows } = await executeQuery(encodeUtf8("select a from s"), new QueryContext(new Session(client.engine)));
	const waits = rows![Symbol.asyncIterator]().next();
	rows!.close();
	assert.equal((await waits).done, true);
	await client.engine.stop();
});

test("a column cannot get another name while a mutation of the stream fails", async () => {
	const client = await StreamClient.start();
	await client.fill("s", "create stream s (a int, b string)", "insert into s (a, b) values (1, 'x')");
	await client.run("alter stream s update a = b where 1");
	const { uuid } = client.stream("s").id;
	assert.equal(
		await client.run("alter stream s rename column a to c"),
		"Code: 341. DB::Exception: Failed to update s, error=error_code=341 " +
			`error_message='Failed to update stream: stream={ns=default name=s id=${uuid}}'. (UNFINISHED)`,
	);
	assert.equal(await client.run("select a, b from table(s)"), "1\tx");
	await client.engine.stop();
});

test("DETACH PARTITION of a stream drops the rows", async () => {
	const client = await StreamClient.start();
	await client.fill("s", "create stream s (a int) primary key a settings mode = 'versioned_kv'", "insert into s (a) values (1)");
	assert.equal(await client.run("alter stream s detach partition tuple_cast()"), "");
	assert.equal(await client.run("select count() from table(s)"), "0");
	assert.equal(await client.run("select count() from system.detached_parts"), "0");
	await client.engine.stop();
});

test("rows that are only in the log keep their values when columns get other names", async () => {
	const client = await StreamClient.start();
	const sums = "select sum(a), sum(b), max(c)";
	await client.run("create stream s (a int32, b int32, c string)");
	await client.run("insert into s (c, a, b) select 'x', number, 2 from numbers(100)");
	const live = client.run(`${sums} from (select a, b, c from s limit 300 settings ${fromLog}) settings ${fromLog}`);
	await new Promise((resolve) => setTimeout(resolve, 20));
	await client.run("alter stream s rename column a to d", "alter stream s rename column b to a", "alter stream s rename column d to b");
	assert.equal(await client.run(`select a, b, c from s limit 2 settings ${fromLog}`), lines("2\t0\tx", "2\t1\tx"));
	await client.run(
		"insert into s (a, c) select number, 'y' from numbers(100)",
		"insert into s (c, b, a) select 'z', 4, 5 from numbers(100)",
	);
	await client.stream("s").flush();
	assert.equal(await client.run(`${sums} from table(s) group by c order by c`), lines("200\t4950\tx", "4950\t0\ty", "500\t400\tz"));
	assert.equal(await live, "5350\t5650\tz");
	await client.engine.stop();
});

test("a query that reads old rows gets each once after the parts were changed", async () => {
	const client = await StreamClient.start();
	for (const settings of ["", " settings min_bytes_for_wide_part = 0"]) {
		await client.fill(
			"s",
			`create stream s (a int32, b int32)${settings}`,
			"insert into s (a, b) values (1, 1)",
			"insert into s (a, b) values (2, 1)",
		);
		await client.run("alter stream s update b = b + 1 where 1 settings mutations_sync = 2", "alter stream s rename column b to c");
		const live = client.run("select a, c, _tp_sn from s limit 3 settings seek_to = 'earliest'");
		await new Promise((resolve) => setTimeout(resolve, 20));
		// The UPDATE is a record of the log, too.
		await client.run("insert into s (a, c) values (3, 1)");
		assert.equal(await live, lines("1\t2\t1", "2\t2\t2", "3\t1\t4"));
		await client.run("drop stream s");
	}
	await client.engine.stop();
});
