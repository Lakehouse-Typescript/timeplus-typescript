import assert from "node:assert/strict";
import { test } from "node:test";
import { TestClient } from "../system/support.ts";

const client = new TestClient();

test("additional_table_filters names tables with their database or by an alias", async () => {
	const run = (filters: string, sql: string) => client.run(`${sql} SETTINGS additional_table_filters = ${filters}`);
	assert.equal(await run("{'system.numbers': 'number > 3'}", "SELECT number FROM system.numbers LIMIT 2"), "4\n5");
	assert.equal(await run("{'n': 'number > 3'}", "SELECT number FROM system.numbers AS n LIMIT 1"), "4");
	assert.equal(await run("{'numbers': 'number > 3'}", "SELECT number FROM system.numbers LIMIT 1"), "0");
	assert.equal(
		await run("{'system.one': 'dummi > dummo'}", "SELECT * FROM system.one"),
		"Code: 47. DB::Exception: Missing columns: 'dummo' 'dummi' while processing query: 'SELECT\n  dummi > dummo, dummy\nFROM\n  system.one', " +
			"required columns: 'dummy' 'dummi' 'dummo', maybe you meant: ['dummy','dummy','dummy']. (UNKNOWN_IDENTIFIER)",
	);
	assert.match(
		await run("{'system.one': 'dummy > 3 AS x'}", "SELECT * FROM system.one"),
		/^Code: 62.*\(additional filter\): failed at position 11/,
	);
});

test("the share of one of several servers", async () => {
	const run = (key: string, count: number, place: number, sql: string, kind = "range") =>
		client.run(
			`${sql} SETTINGS parallel_replicas_custom_key = '${key}', parallel_replicas_count = ${count}, parallel_replica_offset = ${place}, ` +
				`parallel_replicas_custom_key_filter_type = '${kind}'`,
		);
	const facts = (rows: number) => `SELECT min(number), max(number), count() FROM numbers(${rows})`;
	assert.equal(await run("to_uint8(number)", 3, 1, facts(300)), "85\t169\t85");
	assert.equal(await run("to_uint16(number)", 4, 1, facts(100_000)), "16384\t98303\t32768");
	assert.equal(await run("to_uint32(number)", 4_000_000, 1, facts(100_000)), "1073\t2146\t1074");
	assert.equal(await run("number", 3, 2, "SELECT count() FROM numbers(9)"), "0");
	assert.equal(await run("number", 3, 0, "SELECT count() FROM numbers(9)"), "9");
	assert.equal(await run("number", 1, 1, "SELECT count() FROM numbers(9)"), "9");
	assert.match(
		await run("number", 3, 0, "SELECT 1 FROM numbers(9)", "default"),
		/Unknown function positiveModulo\. Maybe you meant: \['positive_modulo'\]/,
	);
	assert.match(
		await run("number", 3, 0, "SELECT * FROM (SELECT number FROM numbers(5))"),
		/^Code: 36.*Storage is unknown when trying to parse custom key/,
	);
	const plan = await run("number", 3, 2, "EXPLAIN SELECT number FROM numbers(9) WHERE number > 1");
	assert.match(plan, /Filter \(WHERE\)\n +Filter \(Parallel replica custom key filter\)\n +ReadFromSystemNumbers/);
	const join = "SELECT count() FROM numbers(9) AS a JOIN numbers(9) AS b ON a.number = b.number";
	assert.equal(await run("number", 3, 2, join), "9");
});
