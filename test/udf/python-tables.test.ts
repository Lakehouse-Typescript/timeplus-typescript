import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { programPath } from "../../src/storage/node-scripts.ts";
import { Server } from "../access/support.ts";
import { TestClient } from "../system/support.ts";

const python = programPath("python3");
const options = python ? {} : { skip: "there is no Python" };
const start = (): TestClient => new TestClient({ userFunctions: { python: () => python } });

const stream = (head: string, source: string, settings: Record<string, string> = {}): string => {
	const list = Object.entries({ type: "python", ...settings }).map(([name, value]) => `${name} = '${value}'`);
	return `CREATE EXTERNAL STREAM ${head} AS $$\n${source}\n$$ SETTINGS ${list.join(", ")}`;
};

const folder = mkdtempSync(join(tmpdir(), "udf-"));
after(() => rmSync(folder, { recursive: true }));

/** Code that writes down what is done, and what has come to the file. */
const logTo = (file: string): string => `def log(line):\n    with open('${join(folder, file)}', 'a') as f: print(line, file=f)\n`;
const lines = (file: string): string => readFileSync(join(folder, file), "utf8").trimEnd();

test("a stream reads what a function gives", options, async () => {
	const client = start();
	const source = "def parts():\n    yield (1, 'one')\n    yield [(2, 'two'), (3, b'three')]\n    yield iter([(4, 'four')])";
	assert.equal(await client.run(stream("parts(n int64, s string)", source)), "");
	assert.equal(await client.run("SELECT * FROM parts"), "1\tone\n2\ttwo\n3\tthree\n4\tfour");
	assert.equal(await client.run("SELECT count(), sum(n) FROM table(parts)"), "4\t10");
	const wrong = stream("wrong(n int64, s string)", "def wrong():\n    yield [(1, 'a', 2)]");
	assert.match(await client.run(wrong, "SELECT n FROM wrong"), /^Code: 2624\. .*row 0 has wrong arity: expected 2, got 3/);
});

test("an endless generator ends with the query", options, async () => {
	const client = start();
	const source = `${logTo("ticks")}import time
def ticks():
    n = 0
    try:
        while True:
            yield n
            n += 1
            time.sleep(0.01)
    finally:
        log('closed')`;
	await client.run(stream("ticks(n int64)", source));
	assert.equal(await client.run("SELECT n FROM ticks WHERE n % 2 = 1 LIMIT 2"), "1\n3");
	const isWritten = (): boolean => existsSync(join(folder, "ticks")) && lines("ticks") !== "";
	for (let i = 0; i < 500 && !isWritten(); i++) await new Promise((resolve) => setTimeout(resolve, 20));
	assert.equal(lines("ticks"), "closed");
});

test("rows are written with the hooks around them", options, async () => {
	const client = start();
	const source = `${logTo("target")}def begin(text): log('begin ' + text)
def end(): log('end')
def flush(): log('flush')
def target(ns, ss): log(repr((ns, ss)))`;
	const hooks = {
		init_function_name: "begin",
		init_function_parameters: "p",
		deinit_function_name: "end",
		flush_function_name: "flush",
	};
	await client.run(stream("target(n int64, s string)", source, hooks));
	assert.equal(await client.run("INSERT INTO target VALUES (1, 'a'), (2, 'b')"), "");
	assert.equal(lines("target"), "begin p\n([1, 2], [b'a', b'b'])\nflush\nend");
});

test("a table function sends rows through a stream", options, async () => {
	const client = start();
	const source = "def double(ns, ss):\n    return [(n * 2, s + b'!') for n, s in zip(ns, ss)]";
	await client.run(stream("double(n int64, s string)", source));
	const from = "(SELECT number::int64 AS a, 'x' AS b FROM numbers(2)), a, b";
	assert.equal(await client.run(`SELECT * FROM python_table(double, ${from})`), "0\tx!\n2\tx!");
	assert.equal(await client.run(`SELECT sum(n) FROM double(${from})`), "2");
	assert.match(await client.run("SELECT * FROM python_table(double, numbers(2), nope)"), /^Code: 36\. .*Column 'nope' not found in source/);
});

test("call gives rows to a function", options, async () => {
	const client = start();
	const source = `${logTo("taken")}def taken(xs): log(repr(xs))`;
	const sql = `CREATE FUNCTION taken(x int32) RETURNS int32 LANGUAGE PYTHON AS $$\n${source}\n$$`;
	assert.equal(await client.run(sql, "INSERT INTO FUNCTION call(taken) VALUES (1), (2)"), "");
	assert.equal(lines("taken"), "[1, 2]");
	assert.match(await client.run("SELECT * FROM python(nope)"), /^Code: 46\. .*Failed to load UDF nope/);
});

test("names of packages are checked before pip is asked", options, async () => {
	// Should one get through all the same, there is nowhere to get it from.
	process.env.PIP_NO_INDEX = "1";
	const client = start();
	const install = (rest: string): Promise<string> => client.run(`SYSTEM INSTALL PYTHON PACKAGE ${rest}`);
	assert.match(await install("'a' INDEX_URL 'nowhere'"), /^Code: 36\. .*Invalid --index-url value 'nowhere'/);
	assert.match(await install("'a b'"), /^Code: 36\. .*Invalid package specification 'a b'/);
	assert.match(await install("'a' '1 2'"), /^Code: 36\. .*Invalid version format '1 2'/);
	assert.match(await install("REQUIREMENTS '-r more.txt'"), /^Code: 36\. .*Requirements line '-r more\.txt' is not supported/);
	assert.match(await new TestClient().run("SYSTEM LIST PYTHON PACKAGES"), /^Code: 2004\./);
});

test("code can log in to the server that it runs in", options, async () => {
	const server = new Server(undefined, { userFunctions: { python: () => python } });
	const body = "return [(__timeplus_local_api_user, __timeplus_local_api_password)]";
	const [user, password] = (
		await server.as("proton", stream("me(user string, password string)", `def me():\n    ${body}`), "SELECT * FROM me")
	).split("\t") as [string, string];
	assert.equal(user, "local_api_user");
	assert.match(password, /^[0-9a-f]{64}$/);
	assert.equal(await server.as(`${user}:${password}`, "SELECT current_user()"), user);
	const top = stream("top(user string)", "seen = '__timeplus_local_api_user' in globals()\ndef top():\n    return [str(seen)]");
	assert.equal(await server.as("proton", top, "SELECT * FROM top"), "False");
	const f =
		"CREATE FUNCTION f(x int8) RETURNS bool LANGUAGE PYTHON AS $$\ndef f(xs):\n    return ['__timeplus_local_api_user' in globals()]\n$$";
	assert.equal(await server.as("proton", f, "SELECT f(1::int8)"), "false");
});
