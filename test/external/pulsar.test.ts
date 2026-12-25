import assert from "node:assert/strict";
import { test } from "node:test";
import { stringToBytes } from "../../src/common/bstr.ts";
import { hashKey } from "../../src/connectors/pulsar/key-hash.ts";
import { parseServiceUrl, topicName } from "../../src/connectors/pulsar/names.ts";
import { MemoryFiles } from "../../src/storage/files.ts";
import { TestClient } from "../system/support.ts";
import { FakePulsar } from "./fake-pulsar.ts";

const pulsar = "type = 'pulsar', service_url = 'pulsar://localhost:6650'";
const whole = (topic: string): string => `persistent://public/default/${topic}`;

async function start(server: FakePulsar, files = new MemoryFiles()): Promise<TestClient> {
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

test("names and addresses", () => {
	assert.equal(topicName("t"), whole("t"));
	assert.equal(topicName("a/b/c"), "persistent://a/b/c");
	assert.equal(topicName("non-persistent://a/b/c"), "non-persistent://a/b/c");
	assert.throws(() => topicName("a/b"), { result: "InvalidTopicName" });
	assert.deepEqual(parseServiceUrl("pulsar+ssl://a,b:1"), {
		usesTls: true,
		usesHttp: false,
		addresses: [
			{ host: "a", port: 6651 },
			{ host: "b", port: 1 },
		],
	});
	assert.throws(() => parseServiceUrl("localhost:6650"), { message: "The scheme part is missing: localhost:6650" });
});

test("keys go to the partitions that Proton chooses", () => {
	const partitions = ["b1", "0", "ddd3", "eeee4", "cc2"].map((key) => hashKey(stringToBytes(key)) % 16);
	assert.deepEqual(partitions, [4, 10, 13, 13, 14]);
});

test("messages with all that belongs to them", async () => {
	const server = new FakePulsar();
	server.put(whole("t"), { payload: "one", key: "k", properties: { b: "2", a: "1" }, eventTime: 1_600_000_000_000 }, { payload: "two" });
	server.put(whole("t"), { payload: "" });
	server.put(whole("t"), { payload: "three" });
	const client = await start(server);
	await client.run(`CREATE EXTERNAL STREAM s (raw string) SETTINGS ${pulsar}, topic = 't'`);
	const columns = "raw, _tp_sn, _tp_time, _tp_append_time, _tp_shard, _tp_message_key, _tp_message_headers, _pulsar_message_id";
	assert.equal(
		await client.run(`SELECT ${columns} FROM table(s)`),
		[
			"one\t0\t2020-09-13 12:26:40.000\t2023-11-14 22:13:20.000\t-1\tk\t{'a':'1','b':'2'}\t[7,0,-1,0]",
			"two\t1\t2023-11-14 22:13:20.000\t2023-11-14 22:13:20.000\t-1\t\t{}\t[7,0,-1,1]",
			"three\t3\t2023-11-14 22:13:22.000\t2023-11-14 22:13:22.000\t-1\t\t{}\t[7,2,-1,0]",
		].join("\n"),
	);
	assert.equal(await client.run("SELECT _tp_sn FROM table(s) SETTINGS seek_to = '2023-11-14 22:13:21'"), "3");
	assert.equal(await client.run("SELECT count() FROM table(s) SETTINGS seek_to = 'latest'"), "0");
	assert.equal(await client.run("SELECT raw FROM s LIMIT 1 SETTINGS seek_to = 'earliest'"), "one");
	assert.equal(
		await client.run("SELECT raw FROM s SETTINGS seek_to = '1'"),
		"Code: 471. DB::Exception: Number based seek_to is not supported in Pulsar external stream. (INVALID_SETTING_VALUE)",
	);
	await client.engine.stop();
	assert.equal(server.guests.size, 0);
});

test("settings are checked", async () => {
	const server = new FakePulsar();
	server.token = "secret";
	const client = await start(server);
	const create = (settings: string, columns = "raw string") => client.run(`CREATE EXTERNAL STREAM s (${columns}) SETTINGS ${settings}`);
	const wrong = (message: string, code = "INVALID_SETTING_VALUE", number = 471) => `Code: ${number}. DB::Exception: ${message}. (${code})`;
	assert.equal(
		await create("type = 'pulsar', topic = 't'"),
		"std::exception. Code: 1001, type: std::invalid_argument, e.what() = The scheme part is missing: ",
	);
	assert.equal(await create(pulsar), wrong("topic cannot be empty"));
	assert.equal(await create(`${pulsar}, topic = 't', client_key = 'k'`), wrong("client_cert and client_key must be used together"));
	const partitions = (topic: string, result: string) =>
		wrong(`Failed to get partitions of topic ${topic} on pulsar://localhost:6650, error=${result}`);
	assert.equal(await create(`${pulsar}, topic = 'a/b'`), partitions("a/b", "InvalidTopicName"));
	assert.equal(await create(`${pulsar}, topic = 't'`), partitions("t", "ConnectError"));
	const login = `${pulsar}, jwt = 'secret'`;
	assert.equal(await create(`${login}, topic = 'a/nowhere/b'`), partitions("a/nowhere/b", "TopicNotFound"));
	assert.equal(
		await create(`${login}, topic = 't'`, "a int, _tp_message_key int"),
		wrong("`_tp_message_key` column must have type of string or fixed_string", "ILLEGAL_COLUMN", 44),
	);
	assert.equal(await create(`${login}, topic = 't'`), "");
	await client.engine.stop();
});

test("rows are written as messages", async () => {
	const server = new FakePulsar();
	server.partitions.set(whole("p"), 16);
	const client = await start(server);
	await client.run(
		`CREATE EXTERNAL STREAM s (a int, _tp_message_key string, _tp_message_headers map(string, string)) SETTINGS ${pulsar}, topic = 'p'`,
	);
	assert.equal(await client.run("INSERT INTO s VALUES (1, 'b1', {'x': 'y'}), (2, 'ddd3', {}), (3, 'eeee4', {})"), "");
	assert.equal(
		await client.run("SELECT * EXCEPT _tp_message_headers, _tp_message_headers['x'], _tp_shard FROM table(s) ORDER BY a"),
		"1\tb1\ty\t4\n2\tddd3\t\t13\n3\teeee4\t\t13",
	);
	assert.equal(await client.run("SELECT a FROM table(s) ORDER BY a SETTINGS shards = '13'"), "2\n3");
	assert.match(
		await client.run("SELECT a FROM table(s) SETTINGS shards = '16'"),
		/Invalid shard 16, available partitions: persistent:.*-partition-0, /,
	);
	await client.run(`CREATE EXTERNAL STREAM r (a int, b string) SETTINGS ${pulsar}, topic = 'r', data_format = 'CSV'`);
	await client.run("INSERT INTO r VALUES (1, 'x'), (2, 'y')");
	assert.deepEqual(server.payloadsOf(whole("r")).length, 1);
	assert.equal(await client.run("SELECT *, _tp_sn FROM table(r)"), "1\tx\t0\n2\ty\t0");
	// Proton does not say that a message was refused.
	server.refuses = 1;
	assert.equal(await client.run("INSERT INTO r VALUES (3, 'z')"), "");
	assert.equal(await client.run("SELECT count() FROM table(r)"), "2");
	assert.equal(
		await client.run("ALTER STREAM r MODIFY SETTING topic = 'a/b'"),
		"Code: 471. DB::Exception: Failed to get partitions of topic a/b on pulsar://localhost:6650, error=InvalidTopicName. (INVALID_SETTING_VALUE)",
	);
	server.put(whole("r"), { payload: "4,u" }, { payload: "five" }, { payload: "6,w" });
	assert.match(await client.run("SELECT a FROM table(r)"), /^Code: 27.* message_id=\(7,1,-1,1\): While executing PulsarSource/s);
	assert.equal(await client.run("SELECT a FROM table(r) SETTINGS input_format_ignore_parsing_errors = 1"), "1\n2\n4\n6");
	await client.engine.stop();
});

test("a view goes on after breaks and restarts, and leaves out what cannot be read", async () => {
	const server = new FakePulsar();
	const files = new MemoryFiles();
	let client = await start(server, files);
	const topic = whole("v");
	server.put(topic, { payload: '{"a":0}' });
	await client.run(`CREATE EXTERNAL STREAM s (a int) SETTINGS ${pulsar}, topic = 'v', data_format = 'JSONEachRow'`);
	const settings = "recovery_policy = 'best_effort', checkpoint_settings = 'interval=1'";
	assert.equal(await client.run(`CREATE MATERIALIZED VIEW v AS SELECT a, _tp_sn AS sn FROM s SETTINGS ${settings}`), "");
	server.put(topic, { payload: '{"a":1}' });
	await new Promise((done) => setTimeout(done, 50));
	server.breakAll();
	server.put(topic, { payload: '{"a":2}' }, { payload: '{"a":"x"}' }, { payload: '{"a":4}' });
	await until(client, "SELECT a, sn FROM table(v) ORDER BY sn", "1\t1\n2\t2\n4\t4");
	await client.engine.stop();
	server.put(topic, { payload: '{"a":5}' });
	client = await start(server, files);
	server.put(topic, { payload: '{"a":6}' });
	await until(client, "SELECT a, sn FROM table(v) WHERE a > 4 ORDER BY sn", "5\t5\n6\t6");
	assert.equal(await client.run("SELECT count() FROM table(v)"), "5");
	await client.engine.stop();
});
