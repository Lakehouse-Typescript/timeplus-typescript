import assert from "node:assert/strict";
import { once } from "node:events";
import { connect, type Socket } from "node:net";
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

it("serves no more clients at once than the configuration allows", async () => {
	const server = await startServer({ max_connections: "2" });
	const open = async (port: number): Promise<{ socket: Socket; answers: () => Promise<string> }> => {
		const socket = connect(port, "127.0.0.1");
		const ended = new Promise<string>((done) => socket.once("close", () => done("closed")));
		await once(socket, "connect");
		const answers = (): Promise<string> => {
			const data = new Promise<string>((done) => socket.once("data", (bytes) => done(String(bytes).split("\r\n", 1)[0]!)));
			socket.write("GET /proton/ping HTTP/1.1\r\nHost: x\r\n\r\n");
			return Promise.race([data, ended]);
		};
		return { socket, answers };
	};
	const [first, second, third] = [await open(server.http), await open(server.http), await open(server.http)];
	assert.equal(await second.answers(), "HTTP/1.1 200 OK");
	const late = third.answers();
	assert.equal(await (await open(server.tableHttp)).answers(), "closed");
	first.socket.destroy();
	assert.equal(await late, "HTTP/1.1 200 OK");
	await server.stop();
});

it("gives streams the settings of the configuration", async () => {
	const server = await startServer({ "settings.stream.default_shards": "2", "settings.stream.min_bytes_for_wide_part": "10M" });
	const ask = async (query: string): Promise<string> => {
		const answer = await fetch(`http://127.0.0.1:${server.http}/?user=proton&password=proton%40t%2B`, { method: "POST", body: query });
		return answer.text();
	};
	const names = "'default_shards', 'min_bytes_for_wide_part', 'max_parts_in_total'";
	const values = await ask(`SELECT value, changed FROM system.stream_settings WHERE name IN (${names}) ORDER BY name`);
	assert.equal(values, "2\t1\n100000\t0\n10000000\t1\n");
	await ask("CREATE STREAM shards_of_mine (a int32)");
	assert.match(await ask("SHOW CREATE shards_of_mine"), /ENGINE = Stream\(2, rand\(\)\)/);
	await server.stop();
});
