import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { setTimeout } from "node:timers/promises";
import { AccessControl } from "../../src/access/access-control.ts";
import { LocalEngine } from "../../src/engine.ts";
import { QueryContext, Session } from "../../src/interpreter/context.ts";
import { executeQuery } from "../../src/interpreter/execute.ts";
import { Server } from "../../src/server/server.ts";
import { MemoryFiles } from "../../src/storage/files.ts";
import type { MergeThreads } from "../../src/storage/threads/merge-threads.ts";
import { startServer, talk } from "./support.ts";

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

it("gives answers to the end when it has to stop, except those without an end", async () => {
	const server = await startServer({ shutdown_wait_unfinished: "3" });
	const address = `http://127.0.0.1:${server.http}/?user=proton&password=proton%40t%2B`;
	const ask = async (query: string): Promise<string> => (await fetch(address, { method: "POST", body: query })).text();
	assert.equal(await ask("CREATE STREAM events (n int32)"), "");
	const finite = ask("SELECT sleep(0.6), 7");
	const endless = ask("SELECT n FROM events").catch(() => "closed");
	while (server.server.engine.queries.size < 2) await setTimeout(5);
	const start = Date.now();
	await server.stop();
	assert.ok(Date.now() - start < 2500);
	assert.equal(await finite, "0\t7\n");
	assert.match(await endless, /^$|closed|Server shutdown is called/);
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

async function post(port: number, query: string): Promise<string> {
	return (await fetch(`http://127.0.0.1:${port}/?user=proton&password=proton%40t%2B`, { method: "POST", body: query })).text();
}

it("gives streams the settings of the configuration", async () => {
	const server = await startServer({ "settings.stream.default_shards": "2", "settings.stream.min_bytes_for_wide_part": "10M" });
	const ask = (query: string): Promise<string> => post(server.http, query);
	const names = "'default_shards', 'min_bytes_for_wide_part', 'max_parts_in_total'";
	const values = await ask(`SELECT value, changed FROM system.stream_settings WHERE name IN (${names}) ORDER BY name`);
	assert.equal(values, "2\t1\n100000\t0\n10000000\t1\n");
	await ask("CREATE STREAM shards_of_mine (a int32)");
	assert.match(await ask("SHOW CREATE shards_of_mine"), /ENGINE = Stream\(2, rand\(\)\)/);
	await server.stop();
});

it("begins in the database of the configuration", async () => {
	const server = await startServer({ default_database: "home" });
	await post(server.http, "CREATE USER guest");
	const answer = await fetch(`http://127.0.0.1:${server.http}/?user=guest`, { method: "POST", body: "SELECT current_database()" });
	assert.equal(await answer.text(), "home\n");
	await server.stop();
});

it("goes on with views where they were when it stopped", async () => {
	const folder = mkdtempSync(join(tmpdir(), "timeplus-views-"));
	const first = await startServer({ path: folder });
	await post(first.http, "CREATE STREAM source (n int32)");
	await post(first.http, "CREATE MATERIALIZED VIEW copies AS SELECT n FROM source");
	await setTimeout(300);
	await post(first.http, "INSERT INTO source (n) VALUES (1), (2)");
	const count = "SELECT count() FROM table(copies)";
	for (let i = 0; i < 100 && (await post(first.http, count)) !== "2\n"; i++) await setTimeout(20);
	await first.stop();
	const second = await startServer({ path: folder });
	await post(second.http, "INSERT INTO source (n) VALUES (3)");
	for (let i = 0; i < 100 && (await post(second.http, `${count} WHERE n = 3`)) !== "1\n"; i++) await setTimeout(20);
	const rows = await post(second.http, count);
	await second.stop();
	rmSync(folder, { recursive: true, force: true });
	assert.equal(rows, "3\n");
});

it("tells browsers that open a port of the native protocol where HTTP is", async () => {
	const server = await startServer();
	try {
		const request = "GET / HTTP/1.1\r\nHost: localhost\r\n\r\n";
		assert.match(
			await talk(server.tcp, request),
			new RegExp(`400 [^]*Port ${server.tcp} is for the native .*[^]*port ${server.http} for HTTP`),
		);
		assert.match(await talk(server.tableTcp, request), new RegExp(`Port ${server.tableTcp} [^]*port ${server.tableHttp} for HTTP`));
	} finally {
		await server.stop();
	}
});

it("keeps the states of queries and the schemas of formats where the configuration wants them", async () => {
	const folder = mkdtempSync(join(tmpdir(), "timeplus-folders-"));
	const checkpoints = join(folder, "states");
	const schemas = join(folder, "schemas");
	const server = await startServer({
		"query_state_checkpoint.path": checkpoints,
		"query_state_checkpoint.light_state_interval": "1",
		format_schema_path: schemas,
	});
	await post(server.http, "CREATE FORMAT SCHEMA person AS 'syntax = \"proto3\"; message Person { string name = 1; }' TYPE Protobuf");
	assert.deepEqual(readdirSync(schemas), ["person.proto"]);
	await post(server.http, "CREATE STREAM source (n int32)");
	await post(server.http, "CREATE STREAM target (n int32)");
	await post(server.http, "CREATE MATERIALIZED VIEW copies INTO target AS SELECT n FROM source");
	const rounds = (): string[] =>
		readdirSync(checkpoints, { recursive: true, encoding: "utf8" }).filter((path) => path.endsWith("committed"));
	for (let i = 0; i < 100 && rounds().length === 0; i++) {
		await post(server.http, `INSERT INTO source (n) VALUES (${i})`);
		await setTimeout(50);
	}
	assert.equal(rounds().length, 1);
	await server.stop();
	rmSync(folder, { recursive: true, force: true });
});

it("lets as many threads help with a query as the configuration says", async () => {
	for (const most of [0, 3]) {
		const { server, stop } = await startServer({ "node.query_threads": String(most) });
		const { queries } = server.engine.merges as MergeThreads;
		await stop();
		assert.equal(queries.most, most);
	}
});
