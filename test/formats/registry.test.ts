import assert from "node:assert/strict";
import { test } from "node:test";
import { MemoryFiles } from "../../src/storage/files.ts";
import { FakeKafka } from "../external/fake-kafka.ts";
import { TestClient } from "../system/support.ts";

const schemas: Readonly<Record<string, string>> = {
	7: 'syntax = "proto3"; message First { int32 a = 1; } message Second { string b = 1; message Inner { int32 a = 1; string b = 2; } }',
	8: '{"type": "record", "name": "r", "fields": [{"name": "a", "type": "long"}, {"name": "b", "type": "string"}]}',
};
const answers: Readonly<Record<string, unknown>> = {
	...Object.fromEntries(Object.entries(schemas).map(([id, schema]) => [`/schemas/ids/${id}`, { schema }])),
	"/subjects/p-value/versions": [1, 2],
	"/subjects/p-value/versions/2": { id: 7, schema: schemas[7] },
	"/subjects/v-value/versions": [3],
	"/subjects/v-value/versions/3": { id: 8, schema: schemas[8] },
};

test("schemas of messages are on a server", async () => {
	const asked: string[] = [];
	const fetch = async (input: unknown): Promise<Response> => {
		const { pathname } = new URL(String(input instanceof Request ? input.url : input));
		asked.push(pathname);
		const answer = answers[pathname];
		return new Response(JSON.stringify(answer ?? { error_code: 40403 }), { status: answer ? 200 : 404 });
	};
	const broker = new FakeKafka();
	broker.createTopic("p");
	broker.createTopic("v");
	const client = new TestClient({ files: new MemoryFiles(), host: broker, web: { fetch } as never });
	await client.engine.start();
	const settings = "type = 'kafka', brokers = 'localhost:9092', kafka_schema_registry_url = 'http://registry'";
	// The messages name the schema 7, and in it the first message, or the one within the second.
	broker.put("p", [{ value: "\0\0\0\0\x07\0\x08\x05" }, { value: "\0\0\0\0\x07\x04\x02\0\x08\x06\x12\x01x" }]);
	await client.run(`CREATE EXTERNAL STREAM p (a int32, b string) SETTINGS ${settings}, topic = 'p', data_format = 'ProtobufSingle'`);
	assert.equal(await client.run("SELECT a, b FROM table(p) ORDER BY a"), "5\t\n6\tx");
	assert.deepEqual(asked, ["/schemas/ids/7"]);
	assert.match(
		await client.run("INSERT INTO p (a, b) VALUES (1, 'x')"),
		/^Code: 48\. .*Write Protobuf data with schema registry is not supported/,
	);

	await client.run(`CREATE EXTERNAL STREAM v (a int64, b string) SETTINGS ${settings}, topic = 'v', data_format = 'Avro'`);
	assert.equal(await client.run("INSERT INTO v (a, b) VALUES (1, 'x'), (2, 'yz')"), "");
	assert.equal(await client.run("SELECT a, b FROM table(v) ORDER BY a"), "1\tx\n2\tyz");
	await client.engine.stop();
});
