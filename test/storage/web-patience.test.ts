import assert from "node:assert/strict";
import { createServer, type Server, type Socket } from "node:net";
import { test } from "node:test";
import { nodeFetch } from "../../src/connectors/node-host.ts";
import { type PatientInit, patientFetch } from "../../src/connectors/patient-fetch.ts";
import { TestClient } from "../system/support.ts";

const late = "Poco::Exception. Code: 1000, e.code() = 0, Timeout";

test("url() does not wait for ever, neither for a connection nor for an answer", async () => {
	const asked: PatientInit[] = [];
	const failing = (code: string): TestClient => {
		const error = Object.assign(new Error("Connect Timeout Error (attempted address: 10.0.0.1:81, timeout: 3000ms)"), { code });
		const fetch = async (_: unknown, init?: PatientInit): Promise<Response> => {
			asked.push(init!);
			throw new TypeError("fetch failed", { cause: error });
		};
		return new TestClient({ web: { fetch } });
	};
	const from = "FROM url('http://web.test:81/', 'CSV', 'a int32') SETTINGS http_max_tries = 1, http_connection_timeout = 3";
	const client = failing("UND_ERR_CONNECT_TIMEOUT");
	assert.equal(await client.run(`SELECT a ${from}`), `${late}: connect timed out: 10.0.0.1:81`);
	assert.equal(asked[0]!.connectTimeout, 3000);

	const silent = new TestClient({ web: { fetch: () => new Promise(() => {}), streamsBodies: true } });
	const patience = "http_max_tries = 1, http_receive_timeout = 1, http_send_timeout = 1";
	const answers = await Promise.all([
		silent.run(`SELECT a FROM url('http://web.test/', 'CSV', 'a int32') SETTINGS ${patience}`),
		silent.run(`INSERT INTO FUNCTION url('http://web.test/', 'CSV', 'a int32') SETTINGS ${patience} SELECT 1`),
	]);
	assert.deepEqual(answers, [late, late]);
});

test("url() asks as many servers at a time as there are threads", async () => {
	let [now, most] = [0, 0];
	const fetch = async (url: unknown): Promise<Response> => {
		most = Math.max(most, ++now);
		await new Promise((done) => setTimeout(done, 20));
		now--;
		const place = new URL(String(url)).pathname.slice(1);
		if (place === "5") throw new TypeError("fetch failed", { cause: Object.assign(new Error("no"), { code: "ECONNREFUSED" }) });
		return new Response(`${place}\n`);
	};
	const read = async (places: string, threads: number, rest = ""): Promise<readonly [string, number]> => {
		most = 0;
		const client = new TestClient({ web: { fetch } });
		const from = `url('http://web.test/${places}', 'CSV', 'a int32')`;
		const rows = await client.run(`SELECT a FROM ${from} ${rest} SETTINGS max_threads = ${threads}, http_max_tries = 1`);
		return [rows.replaceAll("\n", " "), most];
	};
	assert.deepEqual(await read("{1..4}", 1), ["1 2 3 4", 1]);
	assert.deepEqual(await read("{1..4}", 3), ["1 2 3 4", 3]);
	assert.deepEqual(await read("{1..4}", 16), ["1 2 3 4", 4]);
	assert.deepEqual(await read("{1..4}", 2, "LIMIT 1"), ["1", 1]);
	assert.deepEqual(await read("{1..4}", 2, "WHERE a > 0 LIMIT 1"), ["1", 2]);
	assert.match((await read("{1..5}", 16))[0], /Code: 1000/);
});

test("fetch of Node.js with a limit for the connection", async () => {
	const sockets = new Set<Socket>();
	const server: Server = createServer((socket) => {
		sockets.add(socket);
		socket.once("data", () => socket.end("HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nhi"));
	}).listen(0, "127.0.0.1");
	await new Promise((done) => server.once("listening", done));
	const { port } = server.address() as { port: number };
	const answer = await patientFetch(`http://127.0.0.1:${port}/`, { connectTimeout: 5000 });
	assert.equal(await answer.text(), "hi");
	for (const socket of sockets) socket.destroy();
	server.close();
});

test("ports that fetch refuses are for servers too", async () => {
	await assert.rejects(fetch("http://127.0.0.1:1/"), ({ cause }: Error) => /bad port/.test(String(cause)));
	await assert.rejects(nodeFetch("http://127.0.0.1:1/"), ({ cause }: Error) => (cause as { code?: string }).code === "ECONNREFUSED");
});
