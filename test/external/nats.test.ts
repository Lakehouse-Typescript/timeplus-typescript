import assert from "node:assert/strict";
import { test } from "node:test";
import { stringToBytes } from "../../src/common/bstr.ts";
import { NatsKey, readCredentials } from "../../src/connectors/nats/credentials.ts";
import { readHeaders, writeHeaders } from "../../src/connectors/nats/headers.ts";
import { MemoryFiles } from "../../src/storage/files.ts";
import { TestClient } from "../system/support.ts";
import { FakeNats } from "./fake-nats.ts";

const nats = "type = 'nats_jetstream', url = 'nats://localhost:4222', stream_name = 'S'";

async function start(server: FakeNats, files = new MemoryFiles()): Promise<TestClient> {
	const client = new TestClient({ host: server, files });
	await client.engine.start();
	return client;
}

/** Asks until the answer is there, or 5 seconds are over. */
async function until(client: TestClient, sql: string, wanted: string): Promise<void> {
	const end = Date.now() + 5000;
	for (;;) {
		const found = await client.run(sql);
		if (found === wanted) return;
		if (Date.now() > end) assert.equal(found, wanted);
		await new Promise((done) => setTimeout(done, 10));
	}
}

test("messages with all that belongs to them", async () => {
	const server = new FakeNats();
	server.put("a.x", "one", "NATS/1.0\r\nk: v\r\n\r\n");
	server.put("b", "hidden");
	server.put("a.y", "two");
	server.put("a.x", "");
	const client = await start(server);
	assert.equal(await client.run(`CREATE EXTERNAL STREAM s (raw string) SETTINGS ${nats}, subject = 'a.*'`), "");
	const columns = "raw, _tp_sn, _tp_time, _tp_shard, _tp_message_key, _nats_subject, _tp_message_headers";
	assert.equal(
		await client.run(`SELECT ${columns} FROM table(s)`),
		"one\t1\t2023-11-14 22:13:20.000\t0\ta.x\ta.x\t{'k':'v'}\ntwo\t3\t2023-11-14 22:13:22.000\t0\ta.y\ta.y\t{}",
	);
	assert.equal(await client.run("SELECT raw FROM s LIMIT 1"), "one");
	await until(client, "SELECT count() FROM table(s)", "2");
	await client.engine.stop();
	assert.equal(server.consumers.size, 0);
});

test("settings are checked", async () => {
	const client = await start(new FakeNats());
	const create = (settings: string, columns = "raw string") => client.run(`CREATE EXTERNAL STREAM s (${columns}) SETTINGS ${settings}`);
	const wrong = (message: string, code = "INVALID_SETTING_VALUE", number = 471) => `Code: ${number}. DB::Exception: ${message}. (${code})`;
	assert.equal(await create("type = 'nats_jetstream'"), wrong("NATS JetStream: 'url' cannot be empty"));
	assert.equal(
		await create(`${nats}, subject = 'a.*', consumer_name = 'a.b'`),
		wrong("NATS JetStream: 'consumer_name' must not contain '.' or spaces (dots are the NATS subject token delimiter), got 'a.b'"),
	);
	assert.equal(
		await create(`${nats}, subject = 'a.*'`, "a int, _tp_message_key int"),
		wrong(
			"`_tp_message_key` column for NATS JetStream only supports String type (NATS subjects are strings), got int32",
			"ILLEGAL_COLUMN",
			44,
		),
	);
	assert.equal(
		await create("type = 'nats_jetstream', url = 'nats://localhost:4222', stream_name = 'T', subject = 'a.*'"),
		wrong(
			"Failed to get JetStream stream info for 'T' on nats://localhost:4222: Not Found (ensure the stream exists)",
			"CANNOT_CONNECT_SERVER",
			2629,
		),
	);
	assert.equal(
		await create("type = 'nats_jetstream', url = 'localhost:1', stream_name = 'S', subject = 'a.*', max_reconnects = 0"),
		wrong("Failed to connect to NATS server at localhost:1: No server available for connection", "CANNOT_CONNECT_SERVER", 2629),
	);
	await client.engine.stop();
});

test("rows are written as messages", async () => {
	const server = new FakeNats();
	const client = await start(server);
	const columns = "a int, _tp_message_key nullable(string), _tp_message_headers map(string, string)";
	await client.run(`CREATE EXTERNAL STREAM s (${columns}) SETTINGS ${nats}, subject = 'a.x', data_format = 'JSONEachRow'`);
	assert.equal(await client.run("INSERT INTO s VALUES (1, 'a.y', {'k': 'v'}), (2, null, {}), (3, '', {})"), "");
	assert.deepEqual(
		server.messages.map(({ subject, payload, headers }) => [subject, payload, headers]),
		[
			["a.y", '{"a":1}\n', "NATS/1.0\r\nk: v\r\n\r\n"],
			["a.x", '{"a":2}\n', ""],
			["a.x", '{"a":3}\n', ""],
		],
	);
	assert.equal(
		await client.run("INSERT INTO s VALUES (4, 'b', {})"),
		"Code: 2629. DB::Exception: Failed to publish message to JetStream subject 'b': No responders available for request. (CANNOT_CONNECT_SERVER)",
	);
	await client.engine.stop();
});

test("a view gets each message once, whatever happens to the connection or the engine", async () => {
	const server = new FakeNats();
	const files = new MemoryFiles();
	let client = await start(server, files);
	const settings = `${nats}, subject = 'a.*', data_format = 'JSONEachRow', reconnect_wait_ms = 1`;
	for (const [name, consumer] of [
		["one", ""],
		["two", ", consumer_name = 'mine'"],
	]) {
		await client.run(`CREATE EXTERNAL STREAM s_${name} (a int) SETTINGS ${settings}${consumer}`);
		await client.run(`CREATE MATERIALIZED VIEW v_${name} AS SELECT a FROM s_${name}`);
	}
	for (let i = 0; i < 6; i++) {
		for (let k = 0; k < 50; k++) server.put("a.x", `{"a":${i * 50 + k}}`);
		if (i % 2 === 0) server.breakAll();
		await new Promise((done) => setTimeout(done, 30));
	}
	const check = async (wanted: string): Promise<void> => {
		for (const name of ["one", "two"]) await until(client, `SELECT count(), uniq_exact(a), sum(a) FROM table(v_${name})`, wanted);
	};
	await check("300\t300\t44850");
	await client.engine.stop();
	server.put("a.x", '{"a":300}');
	client = await start(server, files);
	server.put("a.x", '{"a":301}');
	await check("302\t302\t45451");
	await client.engine.stop();
});

test("keys, credentials and headers", async () => {
	const seed = "SUACSSL3UAHUDXKFSNVUZRF5UHPMWZ6BFDTJ7M6USDXIEDNPPQYYYCU3VY";
	const key = await NatsKey.from(seed);
	assert.equal(key.publicKey, "UDXU4RCSJNZOIQHZNWXHXORDPRTGNJAHAHFRGZNEEJCPQTT2M7NLCNF4");
	const file = `-----BEGIN NATS USER JWT-----\nabc.def\n------END NATS USER JWT------\n\n-----BEGIN USER NKEY SEED-----\n${seed}\n------END USER NKEY SEED------\n`;
	assert.deepEqual(readCredentials(file), { jwt: "abc.def", seed });
	assert.deepEqual(
		readHeaders(
			writeHeaders([
				["a", "1"],
				["b", "x: y"],
			])!,
		),
		[
			["a", "1"],
			["b", "x: y"],
		],
	);
	assert.deepEqual(readHeaders(stringToBytes("NATS/1.0\r\na:1\r\n\r\n")), [["a", "1"]]);
});
