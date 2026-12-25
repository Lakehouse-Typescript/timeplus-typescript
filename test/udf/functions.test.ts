import assert from "node:assert/strict";
import { test } from "node:test";
import { MemoryFiles } from "../../src/storage/files.ts";
import type { ScriptProcess } from "../../src/storage/scripts.ts";
import { TestClient } from "../system/support.ts";

test("functions in SQL are kept in files", async () => {
	const files = new MemoryFiles();
	const first = new TestClient({ files });
	assert.equal(await first.run("CREATE FUNCTION plus_two AS (x) -> x + 2", "SELECT plus_two(3), plus_two(to_int8(1))"), "5\t3");
	assert.match(await first.run("CREATE FUNCTION plus_two AS (x) -> x"), /^Code: 609\. .*The function 'plus_two' already exists/);
	assert.equal(await first.run("CREATE OR REPLACE FUNCTION plus_two AS (x) -> x + 20", "SELECT plus_two(3)"), "23");
	const second = new TestClient({ files });
	assert.equal(await second.run("SELECT plus_two(3)"), "23");
	assert.equal(await second.run("SHOW FUNCTIONS"), "plus_two\tFunction\tSQL");
	assert.equal(await second.run("SHOW CREATE FUNCTION plus_two"), "CREATE FUNCTION plus_two AS x -> (x + 20)");
	assert.match(await second.run("DROP FUNCTION plus_two", "SELECT plus_two(3)"), /^Code: 46\./);
	assert.equal(await new TestClient({ files }).run("SHOW FUNCTIONS"), "");
});

test("names and lambdas are checked", async () => {
	const client = new TestClient();
	for (const [name, code] of [
		["length", 609],
		["sum", 609],
		["a_if", 2532],
		["`a b`", 2532],
	] as const) {
		assert.match(await client.run(`CREATE FUNCTION ${name} AS (x) -> x`), new RegExp(`^Code: ${code}\\.`), name);
	}
	assert.match(
		await client.run("CREATE FUNCTION loops AS (x) -> loops(x)", "SELECT loops(1)"),
		/^Code: 1\. .*Recursive function call detected/,
	);
});

test("other servers compute functions", async () => {
	const asked: string[] = [];
	const answer = async (_: unknown, init?: RequestInit): Promise<Response> => {
		const body = init!.body as string | Uint8Array;
		const text = typeof body === "string" ? body : new TextDecoder().decode(body);
		asked.push(`${new Headers(init!.headers).get("key")} ${text}`);
		const { x } = JSON.parse(text) as { x: number[] };
		return x.includes(9) ? new Response("too much", { status: 500 }) : Response.json({ result: x.map((one) => `<${one}>`) });
	};
	const client = new TestClient({ web: { fetch: answer as typeof fetch } });
	const made = await client.run(
		"CREATE REMOTE FUNCTION far(x int32) RETURNS string URL 'http://far.example/f' AUTH_METHOD 'auth_header' AUTH_HEADER 'key' AUTH_KEY 'secret'",
	);
	assert.equal(made, "");
	assert.equal(await client.run("SELECT far(number::int32) FROM numbers(3)"), "<0>\n<1>\n<2>");
	assert.equal(asked.length, 1);
	assert.match(asked[0]!, /^secret \{\s*"x": \[0, 1, 2\]\s*\}/);
	assert.match(await client.run("SELECT far(9)"), /^Code: \d+\. .*http:\/\/far\.example\/f.*too much.*http_status: 500/s);
});

test("programs compute functions, and get the rows in their format", async () => {
	/** Turns each line around. */
	const start = (): ScriptProcess => {
		const lines: Uint8Array[] = [];
		let wake: (() => void) | undefined;
		let hasEnded = false;
		return {
			inputs: [
				{
					write: async (bytes) => {
						const text = new TextDecoder().decode(bytes).trimEnd().split("\n");
						const turned = text.map((line) => `{"result":"${(JSON.parse(line) as { x: string }).x.split("").reverse().join("")}"}\n`);
						lines.push(new TextEncoder().encode(turned.join("")));
						wake?.();
					},
					close() {
						hasEnded = true;
						wake?.();
					},
				},
			],
			async read() {
				while (lines.length === 0 && !hasEnded) await new Promise<void>((resolve) => (wake = resolve));
				return lines.shift();
			},
			stop() {
				hasEnded = true;
				wake?.();
			},
		};
	};
	const client = new TestClient({ scripts: { folder: "/scripts", exists: (path) => path === "turn", start } });
	const { FunctionConfig } = await import("../../src/udf/config.ts");
	const { QueryContext, Session } = await import("../../src/interpreter/context.ts");
	const context = new QueryContext(new Session(client.engine, "proton"));
	const config = (command: string) =>
		FunctionConfig.fromJson({
			name: "turned",
			type: "executable",
			command,
			format: "JSONEachRow",
			arguments: [{ name: "x", type: "string" }],
			return_type: "string",
		});
	await assert.rejects(client.engine.userFunctions.create("turned", config("other"), context), /does not exist inside/);
	await client.engine.userFunctions.create("turned", config("turn"), context);
	assert.equal(await client.run("SELECT turned(concat('ab', to_string(number))) FROM numbers(3)"), "0ba\n1ba\n2ba");
});
