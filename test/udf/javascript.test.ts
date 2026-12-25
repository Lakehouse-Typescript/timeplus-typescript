import assert from "node:assert/strict";
import { test } from "node:test";
import { decodeUtf8, encodeUtf8 } from "../../src/common/bstr.ts";
import { StreamClient } from "../stream/client.ts";
import { TestClient } from "../system/support.ts";

const scalar = (name: string, args: string, result: string, body: string): string =>
	`CREATE OR REPLACE FUNCTION ${name}(${args}) RETURNS ${result} LANGUAGE JAVASCRIPT AS $$ function ${name}${body} $$`;

const collector = `CREATE OR REPLACE AGGREGATE FUNCTION collected(x int32) RETURNS string LANGUAGE JAVASCRIPT AS $$ {
	initialize: function() { this.log = "i"; },
	process: function(values) { this.log += JSON.stringify(values); },
	finalize: function() { return this.log; },
	merge: function(other) { this.log += "+" + other; },
	serialize: function() { return this.log; },
	deserialize: function(text) { this.log = "d(" + text + ")"; }
} $$`;

test("a function gets whole blocks", async () => {
	const client = new TestClient();
	const made = await client.run(
		scalar(
			"described",
			"x int64, s string, a array(nullable(int8))",
			"string",
			"(x, s, a) { return x.map((v, i) => JSON.stringify([v, s[i], a[i]])); }",
		),
	);
	assert.equal(made, "");
	const rows = await client.run(encodeUtf8("SELECT described(number::int64, 'é', [number::int8, null]) FROM numbers(2) FORMAT TSVRaw"));
	assert.equal(decodeUtf8(rows), '[0,"é",[0,null]]\n[1,"é",[1,null]]');
	assert.match(
		await client.run(scalar("broken", "x int64", "int64", "(x) { return x.nope(); }"), "SELECT broken(1)"),
		/^Code: 2533\..*nope/s,
	);
});

test("a function does not reach the process", async () => {
	const client = new TestClient();
	const source =
		"(x) { return x.map(() => [typeof process, typeof require, typeof fetch, typeof globalThis.constructor.constructor('return this')().process].join()); }";
	assert.equal(await client.run(scalar("looks", "x int8", "string", source), "SELECT looks(1)"), "undefined,undefined,undefined,undefined");
});

test("code that does not come to an end is stopped", async () => {
	const client = new TestClient();
	const loop = scalar("endless", "x int8", "int8", "(x) { while (true); }");
	const result = await client.run(loop, "SELECT endless(number::int8) FROM numbers(1) SETTINGS max_execution_time = 1");
	assert.match(result, /^Code: 159\. .*Timeout exceeded/);
});

test("aggregate functions keep a state for each group", async () => {
	const client = new TestClient();
	assert.equal(await client.run(collector), "");
	const sql = "SELECT number % 2 AS k, collected(number::int32) FROM numbers(5) GROUP BY k ORDER BY k SETTINGS max_threads = 1";
	assert.equal(await client.run(sql), "0\ti[0,2,4]\n1\ti[1,3]");
	assert.equal(await client.run("SELECT collected_merge(s) FROM (SELECT collected_state(number::int32) AS s FROM numbers(2))"), "i+i[0,1]");
});

test("states of aggregate functions are in checkpoints", async () => {
	const client = await StreamClient.start();
	await client.run(collector, "CREATE STREAM s (x int32)");
	const sql = "CREATE MATERIALIZED VIEW v AS SELECT collected(x) AS log FROM s EMIT PERIODIC 50ms";
	assert.equal(await client.run(sql), "");
	const until = async (last: string): Promise<void> => {
		for (let i = 0; i < 500; i++) {
			if ((await client.run("SELECT log FROM table(v) ORDER BY _tp_sn DESC LIMIT 1")) === last) return;
			await new Promise((resolve) => setTimeout(resolve, 10));
		}
		assert.fail(await client.run("SELECT log FROM table(v)"));
	};
	await client.run("INSERT INTO s (x) VALUES (1), (2)");
	await until("i[1,2]");
	assert.equal(await client.run("SYSTEM PAUSE MATERIALIZED VIEW v", "SYSTEM RESUME MATERIALIZED VIEW v"), "");
	await client.run("INSERT INTO s (x) VALUES (3)");
	await until("d(i[1,2])[3]");
	await client.engine.stop();
});
