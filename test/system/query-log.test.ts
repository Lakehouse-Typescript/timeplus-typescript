import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { startServer, type TestServer } from "../server/support.ts";

const headers = { Authorization: `Basic ${btoa("proton:proton@t+")}`, "User-Agent": "test" };
let server: TestServer;

async function run(query: string, settings: Readonly<Record<string, string>> = {}): Promise<string> {
	const url = `http://127.0.0.1:${server.http}/?${new URLSearchParams(settings)}`;
	const response = await fetch(url, { method: "POST", body: query, headers });
	return (await response.text()).trimEnd();
}

let queries = 0;

/** Runs a query, and gives the rows that the log has about it then. */
async function logged(query: string, columns: string, settings: Readonly<Record<string, string>> = {}): Promise<string[]> {
	const id = `query-${++queries}`;
	await run(query, { ...settings, query_id: id });
	await run("SYSTEM FLUSH LOGS");
	const rows = await run(`SELECT type, ${columns} FROM system.query_log WHERE query_id = '${id}' ORDER BY type FORMAT TSVRaw`);
	return rows === "" ? [] : rows.split("\n");
}

before(async () => {
	server = await startServer({
		"query_log.ttl": "event_date + INTERVAL 30 DAY",
		"query_masking_rules.rule.regexp": "secret([0-9]+)",
		"query_masking_rules.rule.replace": "S(\\1)",
	});
	await run("CREATE STREAM t (a int32, `b c` string, d date) ENGINE = MergeTree ORDER BY a");
	await run("INSERT INTO t VALUES (1, 'x', '2020-01-01'), (2, 'y', '2020-01-02')");
	await run("CREATE VIEW v AS SELECT a FROM t");
});

after(() => server.stop());

test("a server without the section has no log of queries", async () => {
	const other = await startServer();
	try {
		const response = await fetch(`http://127.0.0.1:${other.http}/`, { method: "POST", body: "EXISTS system.query_log", headers });
		assert.equal(await response.text(), "0\n");
	} finally {
		await other.stop();
	}
});

test("each query has a row for its start and one for its end", async () => {
	assert.deepEqual(
		await logged("SELECT a, `b c` FROM t WHERE d > '2020-01-01'", "read_rows, result_rows, query_kind, tables, columns, used_functions"),
		[
			"QueryStart	0	0	Select	['default.t']	['default.t.`b c`','default.t.a','default.t.d']	[]",
			"QueryFinish	2	1	Select	['default.t']	['default.t.`b c`','default.t.a','default.t.d']	['greater']",
		],
	);
	assert.deepEqual(await logged("SELECT a FROM v", "tables, columns"), [
		"QueryStart	['default.t','default.v']	['default.t.a','default.v.a']",
		"QueryFinish	['default.t','default.v']	['default.t.a','default.v.a']",
	]);
	assert.deepEqual(
		await logged("SELECT sum(a), count_if(a > 1) FROM t", "used_aggregate_functions, used_aggregate_function_combinators, used_formats"),
		["QueryStart	[]	[]	[]", "QueryFinish	['count','sum']	['_if']	['TabSeparated']"],
	);
	assert.deepEqual(await logged("ALTER STREAM t ADD COLUMN e int8", "query_kind, databases, tables, columns"), [
		"QueryStart	Alter	['default']	['default.t']	['default.t.e']",
		"QueryFinish	Alter	['default']	['default.t']	['default.t.e']",
	]);
	assert.deepEqual(await logged("EXISTS t", "query_kind, read_rows, result_rows, tables, used_formats"), [
		"QueryStart		0	0	['default.t']	[]",
		"QueryFinish		1	1	['default.t']	['TabSeparated']",
	]);
});

test("errors have their row, before the start or while the query runs", async () => {
	assert.deepEqual(await logged("SELECT a FROM nix", "query_kind, exception_code, exception, tables"), [
		"ExceptionBeforeStart	Select	60	Code: 60. DB::Exception: Stream default.nix doesn't exist. (UNKNOWN_STREAM) (version 3.0.33)	[]",
	]);
	assert.deepEqual(await logged("SELECT throw_if(a = 2) FROM t", "exception_code, stack_trace != ''"), [
		"QueryStart	0	false",
		"ExceptionWhileProcessing	395	false",
	]);
	assert.deepEqual(
		await logged("SELECT throw_if(a = 2) FROM t", "exception_code, stack_trace != ''", { calculate_text_stack_trace: "1" }),
		["QueryStart	0	false", "ExceptionWhileProcessing	395	true"],
	);
	assert.deepEqual(await logged("SELECT 1 +", "query"), []);
});

test("settings say what is logged", async () => {
	const cases: readonly (readonly [settings: Readonly<Record<string, string>>, rows: readonly string[]])[] = [
		[{ log_queries: "0" }, []],
		[{ log_queries_min_type: "QUERY_FINISH" }, ["QueryFinish"]],
		[{ log_queries_min_type: "EXCEPTION_BEFORE_START" }, []],
		[{ log_queries_min_query_duration_ms: "100000" }, []],
		[{ log_queries_probability: "0" }, []],
		[{ log_queries_cut_to_length: "8" }, ["QueryStart	SELECT 1", "QueryFinish	SELECT 1"]],
		[{ log_comment: "why" }, ["QueryStart	SELECT 1 + 1	why", "QueryFinish	SELECT 1 + 1	why"]],
		[{ log_formatted_queries: "1" }, ["QueryStart	SELECT\\n  1 + 1", "QueryFinish	SELECT\\n  1 + 1"]],
	];
	const columns: Readonly<Record<string, string>> = {
		log_queries_cut_to_length: "query",
		log_comment: "query, log_comment",
		log_formatted_queries: "replace_all(formatted_query, '\\n', '\\\\n')",
	};
	for (const [settings, rows] of cases) {
		const [name = ""] = Object.keys(settings);
		const found = await logged("SELECT 1 + 1", columns[name] ?? "''", settings);
		assert.deepEqual(
			found.map((row) => row.trimEnd()),
			rows,
			name,
		);
	}
	assert.deepEqual(await logged("SELECT 1", "length(map_keys(ProfileEvents)) > 0, Settings['max_threads']", { max_threads: "2" }), [
		"QueryStart	false	2",
		"QueryFinish	true	2",
	]);
	const less = { log_profile_events: "0", log_query_settings: "0", max_threads: "2" };
	assert.deepEqual(await logged("SELECT 1", "length(map_keys(ProfileEvents)) > 0, Settings['max_threads'] = ''", less), [
		"QueryStart	false	true",
		"QueryFinish	false	true",
	]);
	assert.deepEqual(await logged("INSERT INTO t (a) VALUES (3)", "query"), []);
	assert.deepEqual(await logged("INSERT INTO t (a) VALUES (3)", "query, tables", { log_insert_query: "1" }), [
		"QueryStart	INSERT INTO t (a) VALUES 	['default.t']",
	]);
});

test("passwords, keys and what the rules name stay out of the log", async () => {
	const cases: readonly (readonly [query: string, text: string])[] = [
		["SELECT encrypt('aes-128-ecb', 'x', '1234567890123456') = ''", "SELECT encrypt('aes-128-ecb', '[HIDDEN]') = ''"],
		["CREATE USER u IDENTIFIED WITH plaintext_password BY 'pw'", "CREATE USER u IDENTIFIED WITH plaintext_password"],
		["SELECT * FROM remote('127.0.0.1:1', system.one, 'u', 'pw')", "SELECT * FROM remote('127.0.0.1:1', system.one, 'u', '[HIDDEN]')"],
		[
			"CREATE EXTERNAL STREAM k (raw string) SETTINGS type = 'kafka', brokers = '127.0.0.1:1', topic = 't', username = 'u', password = 'pw'",
			"CREATE EXTERNAL STREAM k (`raw` string) SETTINGS type = 'kafka', brokers = '127.0.0.1:1', topic = 't', username = 'u', password = '[HIDDEN]'",
		],
		["CREATE NAMED COLLECTION n AS host = 'h', password = 'pw'", "CREATE NAMED COLLECTION n AS host = 'h', password = '[HIDDEN]'"],
		["select 'secret12',  1", "select 'S(12)',  1"],
	];
	for (const [query, text] of cases) assert.equal((await logged(query, "query")).at(0)?.split("\t")[1], text);
	assert.match(await run("SELECT throw_if(1, 'secret77')"), /^Code: 395\. DB::Exception: S\(77\): while/);
	assert.deepEqual(await logged("SELECT {x:int}", "query", { param_x: "5" }), [
		"QueryStart	SELECT _cast(5, 'int')",
		"QueryFinish	SELECT _cast(5, 'int')",
	]);
});
