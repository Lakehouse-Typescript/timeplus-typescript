import assert from "node:assert/strict";
import { test } from "node:test";
import { signedToken } from "../../src/connectors/kafka/amazon.ts";
import { MemoryFiles } from "../../src/storage/files.ts";
import { TestClient } from "../system/support.ts";
import { FakeKafka } from "./fake-kafka.ts";

const kafka = "type = 'kafka', brokers = 'localhost:9092'";

async function start(broker: FakeKafka, files = new MemoryFiles()): Promise<TestClient> {
	const client = new TestClient({ files, host: broker });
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
	const broker = new FakeKafka();
	broker.createTopic("t", 2);
	broker.put("t", [
		{ key: "k1", value: "one", headers: { a: "1", b: "2" }, time: 1_700_000_000_000 },
		{ value: "two", time: 1_700_000_001_000 },
		{ key: "k3", time: 1_700_000_002_000 },
	]);
	broker.put("t", [{ key: "", value: "three", time: 1_700_000_003_500 }], 1);
	const client = await start(broker);
	assert.equal(await client.run(`CREATE EXTERNAL STREAM s (raw string) SETTINGS ${kafka}, topic = 't'`), "");
	const columns = "raw, _tp_shard, _tp_sn, _tp_time, _tp_append_time, _tp_message_key, _tp_message_headers";
	assert.equal(
		await client.run(`SELECT ${columns} FROM table(s) ORDER BY _tp_shard, _tp_sn`),
		[
			"one\t0\t0\t2023-11-14 22:13:20.000\t1970-01-01 00:00:00.000\tk1\t{'a':'1','b':'2'}",
			"two\t0\t1\t2023-11-14 22:13:21.000\t1970-01-01 00:00:00.000\t\t{}",
			"three\t1\t0\t2023-11-14 22:13:23.500\t1970-01-01 00:00:00.000\t\t{}",
		].join("\n"),
	);
	const read = (settings: string): Promise<string> => client.run(`SELECT raw FROM table(s) ORDER BY raw SETTINGS ${settings}`);
	assert.equal(await read("seek_to = '1,1'"), "two");
	assert.equal(await read("seek_to = '2023-11-14 22:13:21'"), "three\ntwo");
	assert.equal(await read("shards = '1'"), "three");
	assert.equal(
		await read("shards = '2'"),
		"Code: 577. DB::Exception: Invalid shard_id=2. The stream has only 2 shards and the max shard id is 1. (INVALID_SHARD_ID)",
	);
	assert.equal(await client.run("SELECT raw FROM s LIMIT 1 SETTINGS seek_to = 'earliest', shards = '1'"), "three");
	await client.engine.stop();
});

test("rows of a format, and messages that are wrong", async () => {
	const broker = new FakeKafka();
	broker.createTopic("t");
	broker.put("t", [{ value: '{"a":1}{"b":"x"}' }, { value: "" }, { value: '{"a":"?"}' }, { value: '{"a":4,"b":"y","c":0}' }]);
	const client = await start(broker);
	await client.run(
		`CREATE EXTERNAL STREAM s (a int32, b string DEFAULT 'none') SETTINGS ${kafka}, topic = 't', data_format = 'JSONEachRow'`,
	);
	assert.match(
		await client.run("SELECT a, b FROM table(s)"),
		/^Code: 27\. .*\(while reading the value of key a\): Failed to parse message topic=t partition=0 offset=2: While executing KafkaSource\. /,
	);
	assert.equal(
		await client.run("SELECT a, b, _tp_sn FROM table(s) SETTINGS input_format_ignore_parsing_errors = 1"),
		"1\t\t0\n0\tx\t0\n4\ty\t3",
	);
	await client.engine.stop();
});

test("rows are written as messages", async () => {
	const broker = new FakeKafka();
	for (const topic of ["one", "each", "keys", "split"]) broker.createTopic(topic, topic === "split" ? 3 : 1);
	const client = await start(broker);
	const create = async (name: string, columns: string, more = ""): Promise<void> => {
		const settings = `${kafka}, topic = '${name}', data_format = 'CSV'${more}`;
		assert.equal(await client.run(`CREATE EXTERNAL STREAM ${name} (${columns}) SETTINGS ${settings}`), "");
	};
	await create("one", "a int32, b string");
	await create("each", "a int32, b string", ", one_message_per_row = true");
	await create("keys", "a int32, _tp_message_key nullable(string), _tp_message_headers map(string, string)");
	await create("split", "a int32", ", sharding_expr = 'to_int(a)'");
	const rows = "VALUES (1, 'x'), (2, 'y')";
	assert.equal(await client.run(`INSERT INTO one ${rows}`, `INSERT INTO each ${rows}`), "");
	assert.equal(await client.run("INSERT INTO keys VALUES (1, 'k', {'h': 'v'}), (2, NULL, {})"), "");
	assert.equal(await client.run("INSERT INTO split SELECT number FROM numbers(6)"), "");
	assert.deepEqual(broker.messages("one"), [{ value: '1,"x"\n2,"y"\n' }]);
	assert.deepEqual(broker.messages("each"), [{ value: '1,"x"\n' }, { value: '2,"y"\n' }]);
	assert.deepEqual(broker.messages("keys"), [
		{ key: "k", value: "1\n", headers: { h: "v" } },
		{ key: "", value: "2\n" },
	]);
	assert.deepEqual(
		[0, 1, 2].map((partition) => broker.messages("split", partition)),
		[[{ value: "0\n3\n" }], [{ value: "1\n4\n" }], [{ value: "2\n5\n" }]],
	);
	assert.equal(await client.run("SELECT total_rows FROM system.tables WHERE name = 'each'"), "2");
	await client.engine.stop();
});

test("a view reads each message once, even if the engine starts again", async () => {
	const broker = new FakeKafka();
	broker.createTopic("t", 2);
	const files = new MemoryFiles();
	let client = await start(broker, files);
	await client.run(
		`CREATE EXTERNAL STREAM s (a int32) SETTINGS ${kafka}, topic = 't', data_format = 'JSONEachRow'`,
		"CREATE STREAM t (a int32)",
	);
	broker.put("t", [{ value: '{"a":1}' }]);
	assert.equal(await client.run("CREATE MATERIALIZED VIEW v INTO t AS SELECT a FROM s SETTINGS seek_to = 'earliest'"), "");
	broker.put("t", [{ value: '{"a":2}' }], 1);
	await until(client, "SELECT a FROM table(t) ORDER BY a", "1\n2");
	await client.engine.stop();
	broker.put("t", [{ value: '{"a":3}' }]);
	client = await start(broker, files);
	broker.put("t", [{ value: '{"a":4}' }], 1);
	await until(client, "SELECT a FROM table(t) ORDER BY a", "1\n2\n3\n4");
	await client.engine.stop();
});

test("Amazon knows a client by its keys", async () => {
	const keys = { accessKey: "AKID", secretKey: "secret", token: "session/+" };
	const url = atob(
		signedToken("eu-west-1", keys, Date.UTC(2026, 0, 2, 3, 4, 5))
			.replace(/-/g, "+")
			.replace(/_/g, "/"),
	);
	const place = "20260102%2Feu-west-1%2Fkafka-cluster%2Faws4_request";
	const expected = [
		"https://kafka.eu-west-1.amazonaws.com/?Action=kafka-cluster%3AConnect&X-Amz-Algorithm=AWS4-HMAC-SHA256",
		`X-Amz-Credential=AKID%2F${place}&X-Amz-Date=20260102T030405Z&X-Amz-Expires=900&X-Amz-Security-Token=session%2F%2B`,
		"X-Amz-SignedHeaders=host&X-Amz-Signature=2af5df010cfd709b907c11cd110bfc93308cb1ab396e7498d3017139c0c279ea",
		"User-Agent=proton%2F3.0.33",
	];
	assert.equal(url, expected.join("&"));
	const broker = new FakeKafka();
	broker.createTopic("t");
	const client = await start(broker);
	const create = `CREATE EXTERNAL STREAM s (a string) SETTINGS type = 'kafka', topic = 't', security_protocol = 'SASL_PLAINTEXT', sasl_mechanism = 'AWS_MSK_IAM'`;
	assert.equal(
		await client.run(`${create}, brokers = 'localhost:9092'`),
		"Code: 471. DB::Exception: Cannot extracted region from brokers, please use the `region` setting. (INVALID_SETTING_VALUE)",
	);
	const amazon = `${create}, brokers = 'b-1.x.c2.kafka.us-east-1.amazonaws.com:9098'`;
	assert.equal(await client.run(amazon), "Code: 2656. DB::Exception: No AWS credentials available. (AWS_ERROR)");
	Object.assign(broker.environment, { AWS_ACCESS_KEY_ID: "AKID", AWS_SECRET_ACCESS_KEY: "secret" });
	await client.engine.stop();
	const other = await start(broker);
	assert.equal(await other.run(amazon), "");
	const [greeting, address] = broker.logins[0]!.split("\x01");
	assert.equal(greeting, "n,,");
	assert.match(address!, /^auth=Bearer aHR0cHM6Ly9rYWZrYS51cy1lYXN0LTEuYW1hem9uYXdzLmNvbS8[\w-]+$/);
	assert.equal(await other.run("SELECT count() FROM table(s)"), "0");
	assert.equal(new Set(broker.logins).size, 1);
	await other.engine.stop();
});

test("settings are checked", async () => {
	const broker = new FakeKafka();
	broker.createTopic("t");
	const client = await start(broker);
	const create = (settings: string, columns = "a string"): Promise<string> =>
		client.run(`CREATE EXTERNAL STREAM s (${columns}) SETTINGS ${settings}`);
	const cases: readonly [answer: string, settings: string, columns?: string][] = [
		["Code: 674. DB::Exception: Failed to get partition count for topic=nope. (RESOURCE_NOT_FOUND)", `${kafka}, topic = 'nope'`],
		["Code: 471. DB::Exception: Empty `topic` setting for kafka external stream. (INVALID_SETTING_VALUE)", kafka],
		[
			"Code: 471. DB::Exception: Unsupported property group.id. (INVALID_SETTING_VALUE)",
			`${kafka}, topic = 't', properties = 'group.id=x'`,
		],
		[
			"Code: 44. DB::Exception: `_tp_message_key` column does not support type date. (ILLEGAL_COLUMN)",
			`${kafka}, topic = 't'`,
			"_tp_message_key date",
		],
		[
			"Code: 36. DB::Exception: Failed to create kafka handle: Unsupported SASL mechanism: plain. (BAD_ARGUMENTS)",
			`${kafka}, topic = 't', security_protocol = 'SASL_PLAINTEXT', sasl_mechanism = 'plain', username = 'a', password = 'b'`,
		],
	];
	for (const [answer, settings, columns] of cases) assert.equal(await create(settings, columns), answer);
	assert.equal(await create(`${kafka}, topic = 't'`), "");
	assert.equal(
		await client.run("ALTER STREAM s MODIFY SETTING topic = ''"),
		"Code: 471. DB::Exception: Empty `topic` setting for kafka external stream. (INVALID_SETTING_VALUE)",
	);
	await client.engine.stop();
});
