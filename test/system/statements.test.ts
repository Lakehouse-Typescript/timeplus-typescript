import assert from "node:assert/strict";
import { test } from "node:test";
import { TestClient } from "./support.ts";

const endless = "SELECT count() FROM system.numbers WHERE NOT ignore(number) FORMAT Null";

test("KILL QUERY ends other queries, and SYNC waits for that", async () => {
	const client = new TestClient();
	const running = client.runAs("long", endless);
	await new Promise((resolve) => setTimeout(resolve, 5));
	assert.equal(await client.run("SELECT query_id, user, interface FROM system.processes WHERE query_id = 'long'"), "long\tproton\t6");
	const condition = "WHERE query_id != ''";
	assert.equal(await client.run(`KILL QUERY ${condition} TEST`), `unknown_status\tlong\tproton\t${endless}`);
	assert.equal(await client.run(`KILL QUERY ${condition} SYNC`), `finished\tlong\tproton\t${endless}`);
	assert.equal(await running, "Code: 394. DB::Exception: Query was cancelled. (QUERY_WAS_CANCELLED)");
	assert.equal(await client.run(`KILL QUERY ${condition} SYNC`), "");
	assert.equal(await client.run("SELECT value FROM system.metrics WHERE metric = 'Query'"), "1");
});

test("KILL MUTATION lets the parts be as they are", async () => {
	const client = new TestClient();
	await client.run(
		"CREATE STREAM t (a int32, b string) ENGINE = MergeTree ORDER BY a",
		"INSERT INTO t VALUES (1, 'x')",
		"SYSTEM STOP MERGES t",
		"ALTER STREAM t UPDATE b = 'y' WHERE a = 1",
	);
	const mutations = "SELECT table, mutation_id, command, parts_to_do_names, is_done FROM system.mutations";
	assert.equal(await client.run(mutations), "t\tmutation_2.txt\tUPDATE b = \\'y\\' WHERE a = 1\t['all_1_1_0']\t0");
	const killed = "default\tt\tmutation_2.txt\tUPDATE b = \\'y\\' WHERE a = 1";
	assert.equal(await client.run("KILL MUTATION WHERE table = 't' TEST"), `unknown_status\t${killed}`);
	assert.equal(await client.run("KILL MUTATION WHERE table = 't'"), `waiting\t${killed}`);
	assert.equal(await client.run(mutations), "");
});

test("SYSTEM STOP MERGES holds until SYSTEM START MERGES", async () => {
	const client = new TestClient();
	const optimize = "OPTIMIZE STREAM t FINAL SETTINGS optimize_throw_if_noop = 1";
	await client.run("CREATE STREAM t (a int32) ENGINE = MergeTree ORDER BY a", "INSERT INTO t VALUES (1)", "INSERT INTO t VALUES (2)");
	await client.run("SYSTEM STOP MERGES t", "SYSTEM STOP MERGES");
	assert.match(await client.run(optimize), /ABORTED/);
	assert.equal(await client.run("SYSTEM START MERGES", optimize, "SELECT name FROM system.parts WHERE active"), "all_1_2_1");
});

test("Log levels by the names of the sources", async () => {
	const lines: string[] = [];
	const client = new TestClient({ log: (_level, source) => lines.push(source) });
	const { engine } = client;
	engine.log("debug", "one", "");
	engine.log("debug", "two", "");
	assert.equal(await client.run("SYSTEM SET LOG LEVEL error FOR 'on.'", "SYSTEM SHOW LOGGERS"), "root\tTrace\none\tError\ntwo\tTrace");
	engine.log("debug", "one", "");
	engine.log("debug", "two", "");
	assert.deepEqual(lines, ["one", "two", "two"]);
	assert.match(await client.run("SYSTEM SET LOG LEVEL error FOR 'x'"), /No loggers found matching pattern 'x'/);
	assert.equal(await client.run("SYSTEM SET LOG LEVEL none", "SYSTEM SHOW LOGGERS"), "root\tUnknown\none\tUnknown\ntwo\tUnknown");
});

test("Types of columns that no query reads are checked all the same", async () => {
	const client = new TestClient();
	assert.match(await client.run("SELECT 1 FROM (SELECT number = 'a' AS x FROM numbers(3))"), /^Code: 53\. /);
	assert.match(await client.run("SELECT 1 FROM (SELECT to_string(number) <= 1 FROM numbers(3))"), /^Code: 386\. /);
	assert.match(await client.run("SELECT count() FROM (SELECT to_string(number) <= 1 FROM numbers(3))"), /^Code: 386\. /);
});

test("A mistake in the types comes up before a column that a later step does not find", async () => {
	const query = (key: string) =>
		`SELECT lower(a) AS c, rank() OVER (PARTITION BY b ORDER BY ${key}) FROM (SELECT to_string(number) AS a, to_string(number) AS b, number > 1 AS d, number::decimal(10, 2) AS e FROM numbers(4)) LIMIT 3 BY c`;
	const client = new TestClient();
	assert.match(await client.run(query("if(d, 2.5::decimal(9, 1), e)")), /^Code: 48\. /);
	assert.match(await client.run(query("e")), /^Code: 10\. DB::Exception: Not found column a in block/);
});

test("A condition that always holds is a step of its own behind a lambda", async () => {
	const client = new TestClient();
	const query = (values: string) => `SELECT count() FROM (SELECT DISTINCT 1 FROM numbers(1) ARRAY JOIN ${values} AS e WHERE 1)`;
	assert.equal(await client.run(query("array_map(x -> x, []::array(uint8))")), "0");
	assert.equal(await client.run(query("range(number)")), "1");
});

test("A call that fails for its constant fails also after the same call with other rows", async () => {
	const client = new TestClient();
	const join = (key: string) =>
		`SELECT a.n FROM (SELECT number AS n FROM numbers(3)) AS a ANY LEFT JOIN (SELECT ${key} AS k FROM numbers(3)) AS b ON a.n::string = b.k::string WHERE b.k IS NOT NULL`;
	assert.equal(await client.run(join("null_if(number::int32, 0)")), "1\n2");
	assert.match(await client.run(join("to_int32_or_null('')")), /^Code: 349\. /);
	assert.equal(await client.run(join("to_int32_or_null('2')")), "2");
	assert.match(await client.run(join("to_int32_or_null('')")), /^Code: 349\. /);
});

test("Grouping sets have no names to read in the order of the keys", async () => {
	const client = new TestClient();
	const query = (from: string, group: string) =>
		`SELECT count() FROM ${from} GROUP BY ${group} SETTINGS optimize_aggregation_in_order = 1, query_plan_aggregation_in_order = 0`;
	const error = "Code: 49. DB::Exception: Trying to get name of not a column: ExpressionList. (LOGICAL_ERROR)";
	assert.equal(await client.run(query("numbers(2)", "GROUPING SETS ((number), ())")), error);
	assert.equal(await client.run(query("numbers(2)", "number WITH ROLLUP")), "1\n1\n2");
	assert.equal(await client.run(query("(SELECT number FROM numbers(2))", "GROUPING SETS ((number), ())")), "1\n1\n2");
});

test("A condition over constants of a table can fail for any other value, or hold whatever they are", async () => {
	const client = new TestClient();
	const choice = "if(k, 0::decimal(9, 1), 1::decimal(9, 2))";
	assert.equal(await client.run(`SELECT count() FROM (SELECT 1 AS k) WHERE ${choice} = 0`), "1");
	const join = (values: string) => `SELECT count() FROM (SELECT 1 AS k) AS a CROSS JOIN (SELECT ${values} AS v) AS b`;
	assert.match(await client.run(`${join("2")} WHERE ${choice} = 0`), /^Code: 48\. /);
	assert.equal(await client.run("SELECT count() FROM numbers(3) WHERE if(number = 5, true, true)"), "3");
});

test("A null of a dictionary stands above the default value", async () => {
	const client = new TestClient();
	const query = "SELECT assume_not_null(x) FROM (SELECT if(number = 1, null, 'a')::low_cardinality(nullable(string)) AS x FROM numbers(3))";
	assert.equal(await client.run(query), "a\n\na");
});

test("Errors about names show a query without the constant of ON, and with the value of a subquery as columns have it", async () => {
	const client = new TestClient();
	const error = await client.run("SELECT x FROM (SELECT 1 AS a) AS a LEFT JOIN (SELECT 2 AS b) AS b ON 1 WHERE (SELECT true)");
	assert.match(
		error,
		/\) AS b\nWHERE\n {2}_cast\(1, 'nullable\(bool\)'\) AS _subquery\d+', required columns: 'x' 'x', joined columns: 'b'/,
	);
});

test("The result of a call for no rows is the constant that it is for others, if it is one", async () => {
	const client = new TestClient();
	const query = (condition: string) =>
		"SELECT l.a FROM (SELECT null::nullable(uint64) AS a) AS l " +
		`LEFT JOIN (SELECT number::string AS s, number AS b FROM numbers(2)) AS r ON l.a = r.b WHERE ${condition}`;
	assert.equal(await client.run(query("multi_if(true, '1', true, r.s, 'none') LIKE '%1%'")), "\\N");
	assert.equal(await client.run(query("if(true, 0, r.s = '') OR multi_if(false, 1, true, 0, r.s = '')")), "");
});
