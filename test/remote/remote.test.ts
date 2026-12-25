import assert from "node:assert/strict";
import { test } from "node:test";
import { QueryContext, Session } from "../../src/interpreter/context.ts";
import { executeQuery } from "../../src/interpreter/execute.ts";
import type { Stage } from "../../src/interpreter/query.ts";
import { expandAddresses, parseAddress } from "../../src/storage/remote/addresses.ts";
import { matchColumns } from "../../src/storage/remote/match-columns.ts";
import { TestClient } from "../system/support.ts";

const one = "remote('127.0.0.1', system.one, 'proton', 'proton@t+')";
const two = "remote('127.0.0.{1,2}', system.one, 'proton', 'proton@t+')";

test("patterns of addresses", () => {
	assert.deepEqual(expandAddresses("a{1..3},b{x,y}c", ",", 100), ["a1", "a2", "a3", "bxc", "byc"]);
	assert.deepEqual(expandAddresses("h{08..10}", ",", 100), ["h08", "h09", "h10"]);
	assert.deepEqual(expandAddresses("a|b{1|2}{1,2}", "|", 100), ["a", "b1{1,2}", "b2{1,2}"]);
	assert.throws(() => expandAddresses("h{1..200}", ",", 100), { codeName: "BAD_ARGUMENTS" });
	assert.deepEqual(parseAddress("host:12", 8463), { host: "host", port: 12 });
	assert.deepEqual(parseAddress("[::1]", 8463), { host: "[::1]", port: 8463 });
});

test("columns of another server", () => {
	const named = (names: string) => Array.from(names, (name) => ({ name }));
	assert.deepEqual(matchColumns(named("abc"), named("ca")), [2, 0]);
	assert.deepEqual(matchColumns(named("abc"), named("xcy")), [0, 2, 1]);
	assert.throws(() => matchColumns(named("abc"), named("ax")), { codeName: "NUMBER_OF_COLUMNS_DOESNT_MATCH" });
});

test("queries over other servers", async () => {
	const client = new TestClient();
	assert.equal(await client.run(`SELECT shard_num(), shard_count(), _shard_num, dummy FROM ${two} ORDER BY 1`), "1\t2\t1\t0\n2\t2\t2\t0");
	assert.equal(await client.run(`SELECT count(), avg(dummy), shard_num() AS s FROM ${two} GROUP BY s ORDER BY s`), "1\t0\t1\n1\t0\t2");
	assert.equal(await client.run(`SELECT dummy, count() FROM ${two} GROUP BY dummy`), "0\t2");
	assert.equal(await client.run(`SELECT count() FROM ${two} GROUP BY hostname(), version()`), "2");
	assert.equal(await client.run(`SELECT DISTINCT dummy FROM ${two}`), "0");
	assert.equal(await client.run(`SELECT a.dummy, number FROM ${one} AS a JOIN numbers(3) AS b ON a.dummy = b.number`), "0\t0");
	assert.equal(await client.run("SELECT sum(dummy) FROM remote('127.0.0.{1,2}', system.one, 'proton', 'proton@t+')"), "0");
	assert.match(await client.run("SELECT * FROM remote('127.0.0.1', system.nope)"), /\(NO_REMOTE_SHARD_AVAILABLE\)$/);
});

test("columns of a query that stops at a stage", async () => {
	const session = new Session(new TestClient().engine, "proton");
	const names = async (sql: string, stage: Stage): Promise<string> => {
		const { header, rows } = await executeQuery(sql, new QueryContext(session, { stage }));
		await rows?.close();
		return header.map(({ name }) => name).join(", ");
	};
	const constant = "SELECT 1 AS foo";
	assert.equal(await names(constant, "fetch_columns"), "dummy");
	assert.equal(await names(constant, "with_mergeable_state"), "1");
	assert.equal(await names(constant, "after_aggregation"), "1");
	assert.equal(await names(constant, "complete"), "foo");
	const window = "SELECT number AS n, count() OVER () AS c FROM numbers(2) ORDER BY n";
	assert.equal(await names(window, "after_aggregation_and_limit"), "number");
	const grouped = "SELECT dummy + 1 AS x, count() FROM system.one GROUP BY x";
	assert.equal(await names(grouped, "with_mergeable_state"), "plus(dummy, 1), count()");
});

test("rows for other servers", async () => {
	const client = new TestClient();
	await client.run("CREATE STREAM t (a int32, b string DEFAULT 'q') ENGINE = MergeTree ORDER BY a");
	const table = (...rest: string[]) => `remote('127.0.0.{1,2}', ${["default.t", "'proton'", "'proton@t+'", ...rest].join(", ")})`;
	await client.run(
		`INSERT INTO FUNCTION ${table("a")} (a) SELECT number FROM numbers(3)`,
		`INSERT INTO FUNCTION ${table()} (a, b) SETTINGS insert_shard_id = 2 SELECT 7, 'w'`,
	);
	assert.equal(await client.run("SELECT a, b FROM t ORDER BY a"), "0\tq\n1\tq\n2\tq\n7\tw");
	assert.match(await client.run(`INSERT INTO FUNCTION ${table()} (a) SELECT 1`), /\(STORAGE_REQUIRES_PARAMETER\)$/);
	assert.match(await client.run(`INSERT INTO FUNCTION ${table("b")} (a) SELECT 1`), /\(TYPE_MISMATCH\)$/);
});
