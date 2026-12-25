import assert from "node:assert/strict";
import { it } from "node:test";
import { AccessControl } from "../../src/access/access-control.ts";
import { LocalEngine } from "../../src/engine.ts";
import { QueryContext, Session } from "../../src/interpreter/context.ts";
import { executeQuery } from "../../src/interpreter/execute.ts";
import { Server } from "../../src/server/server.ts";
import { MemoryFiles } from "../../src/storage/files.ts";
import { startServer } from "./support.ts";

it("gives Prometheus all numbers with their kinds and descriptions", async () => {
	const server = await startServer();
	const answer = await fetch(`http://127.0.0.1:${server.prometheus}/metrics`);
	assert.equal(answer.headers.get("content-type"), "text/plain; version=0.0.4; charset=UTF-8");
	const lines = (await answer.text()).split("\n");
	const at = lines.indexOf("# TYPE ProtonProfileEvents_InsertQuery counter");
	assert.equal(lines[at - 1], "# HELP ProtonProfileEvents_InsertQuery Same as Query, but only for INSERT queries.");
	assert.equal(lines[at + 1], "ProtonProfileEvents_InsertQuery 0");
	assert.ok(lines.includes("# TYPE ProtonMetrics_TCPConnection gauge"));
	assert.ok(lines.includes("ProtonMetrics_TCPConnection 0"));
	assert.ok(lines.includes("ProtonMetrics_HTTPConnection 1"));
	assert.equal((await fetch(`http://127.0.0.1:${server.prometheus}/`)).status, 404);
	await server.stop();
});

it("opens ports for a database that is open already, and leaves it open", async () => {
	const files = new MemoryFiles();
	const engine = new LocalEngine({ files, access: new AccessControl({ files, timeZone: "UTC" }) });
	await engine.start();
	const server = new Server({ engine, ports: { http: 0, table_http: 0 }, hosts: ["127.0.0.1"] });
	await server.start();
	const { http, table_http: tables, tcp } = server.ports;
	assert.equal(tcp, undefined);
	const ask = async (port: number | undefined, query: string): Promise<string> =>
		(await fetch(`http://127.0.0.1:${port}/`, { method: "POST", body: query })).text();
	assert.equal(await ask(http, "CREATE STREAM numbers_of_mine (n int32) ENGINE = Memory"), "");
	assert.equal(await ask(http, "INSERT INTO numbers_of_mine (n) VALUES (1), (2)"), "");
	assert.equal(await ask(tables, "SELECT sum(n) FROM numbers_of_mine"), "3\n");
	await server.stop();
	await assert.rejects(fetch(`http://127.0.0.1:${http}/`));
	const context = new QueryContext(new Session(engine, ""), { internal: true });
	const { rows } = await executeQuery("SELECT count() FROM numbers_of_mine", context);
	for await (const chunk of rows!) assert.equal(chunk.columns[0]!.get(0), 2n);
	await engine.stop();
});
