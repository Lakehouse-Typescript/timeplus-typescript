import assert from "node:assert/strict";
import { test } from "node:test";
import { type Bson, BsonValue, type Document, kinds } from "../../src/connectors/mongodb/bson.ts";
import { binary } from "../../src/connectors/mongodb/connection.ts";
import { MongoUri } from "../../src/connectors/mongodb/uri.ts";
import { decimalText } from "../../src/storage/external/mongodb/text.ts";
import { TestClient } from "../system/support.ts";
import { batch, FakeMongo } from "./fake-mongo.ts";

const bytesOf = (hex: string): Uint8Array => Uint8Array.from(Buffer.from(hex, "hex"));
const id = new BsonValue(kinds.oid, bytesOf("6b2e5b875224627f900b9102"));

function time(milliseconds: number): BsonValue {
	const bytes = new Uint8Array(8);
	new DataView(bytes.buffer).setBigInt64(0, BigInt(milliseconds), true);
	return new BsonValue(kinds.date, bytes);
}

async function start(host: FakeMongo): Promise<TestClient> {
	const client = new TestClient({ host });
	await client.engine.start();
	return client;
}

const external = (columns: string, uri = "mongodb://localhost/test"): string =>
	`CREATE EXTERNAL TABLE t (${columns}) SETTINGS type = 'mongodb', collection = 'c', uri = '${uri}'`;

test("decimal numbers of 128 bits", () => {
	const text = (high: bigint, low: bigint): string => {
		const view = new DataView(new ArrayBuffer(16));
		view.setBigUint64(0, low, true);
		view.setBigUint64(8, high, true);
		return decimalText(view, 0);
	};
	assert.equal(text(0x303c000000000000n, 150n), "1.50");
	assert.equal(text(0xb076000000000000n, 1234n), "-1.234E+30");
	assert.equal(text(0x3028000000000000n, 1234n), "1.234E-9");
	assert.equal(text(0x302e000000000000n, 1234n), "0.000001234");
	assert.equal(text(0xb03a000000000000n, 0n), "-0.000");
	assert.equal(text(0x5fffed09bead87c0n, 0x378d8e63ffffffffn), "9.999999999999999999999999999999999E+6144");
	assert.equal(text(0xf800000000000000n, 0n), "-Infinity");
	assert.equal(text(0x7c00000000000000n, 0n), "NaN");
});

test("addresses", () => {
	const { hosts, user, password, database, readPreference } = new MongoUri(
		"mongodb://u:p%40@[::1]:5,Host/db?readPreference=secondary&readPreferenceTags=a:b,c:d&readPreferenceTags=",
	);
	assert.deepEqual(hosts, [
		{ host: "::1", port: 5 },
		{ host: "host", port: 27017 },
	]);
	assert.deepEqual([user, password, database], ["u", "p@", "db"]);
	assert.deepEqual(readPreference, { mode: "secondary", tags: [{ a: "b", c: "d" }, {}], maxStaleness: undefined });
	const refused: Record<string, string> = {
		"http://h": "Invalid URI Schema, expecting 'mongodb://' or 'mongodb+srv://'",
		"mongodb://h:x/": "Invalid host string in URI",
		"mongodb://h/?tls=x": 'Unsupported value for "tls": "x"',
		"mongodb://h/?a": 'URI option "a" contains no "=" sign',
		"mongodb://h/a.b": "Invalid database name in URI",
		"mongodb://a,b/?directConnection=true": "Multiple seeds not allowed with directConnection option",
	};
	for (const [uri, message] of Object.entries(refused)) assert.throws(() => new MongoUri(uri), { message });
});

test("a table of MongoDB", async () => {
	const uuid = binary(bytesOf("61f0c4045cb311e7907ba6006ad3dba0"), 4);
	const rows: Document[] = [
		{ _id: id, n: 7n, s: "a\tb", a: [[1, 2], []], d: time(1715953506789), u: uuid, more: 1 },
		{ s: 1.5, n: 2.9, _id: "x", a: null, d: time(-5000) },
		{ s: { a: [1, null, "é"], b: true } },
	];
	const wrong: Record<string, Document> = { list: { a: [1] }, number: { n: "7" } };
	const server = new FakeMongo({ 27017: { maxWriteBatchSize: 2 } }, (command) => {
		if ("getMore" in command) return batch(rows.slice(2), 0n, "nextBatch");
		if ("insert" in command) return { n: 1 };
		if (command.find !== "c") return batch([wrong[String(command.find)] ?? {}]);
		return command.find === "c" && !command.limit ? batch(rows.slice(0, 2), 5n) : batch(rows.slice(0, 1));
	});
	const client = await start(server);
	const columns = "_id string, n nullable(int64), s string, a array(array(int32)), d datetime64(3, 'UTC'), u uuid, day date";
	assert.equal(await client.run(external(columns)), "");
	assert.deepEqual((await client.run("SELECT * EXCEPT day FROM t")).split("\n"), [
		"6b2e5b875224627f900b9102\t7\ta\\tb\t[[1,2],[]]\t2024-05-17 13:45:06.789\t61f0c404-5cb3-11e7-907b-a6006ad3dba0",
		"x\t2\t1.500000\t[]\t1969-12-31 23:59:55.000\t00000000-0000-0000-0000-000000000000",
		'\t\\N\t{"a":[1,null,"é"],"b":true}\t[]\t1970-01-01 00:00:00.000\t00000000-0000-0000-0000-000000000000',
	]);
	assert.deepEqual(
		server.heard.map(({ find, getMore, collection }) => [find, getMore, collection]),
		[
			["c", undefined, undefined],
			[undefined, 5n, "c"],
		],
	);

	const heard = async (query: string): Promise<Record<string, Bson | undefined>> => {
		server.heard.length = 0;
		const answer = await client.run(query);
		assert.ok(server.heard[0], answer);
		const { find: _, $db, projection, ...rest } = server.heard[0];
		assert.equal($db, "test");
		return rest;
	};
	assert.deepEqual(await heard("SELECT n FROM t WHERE (n = 1 OR 2 < n) AND s != 'x' LIMIT 5"), {
		filter: { $and: [{ $or: [{ n: { $eq: 1 } }, { n: { $gt: 2 } }] }, { s: { $ne: "x" } }] },
		limit: 5,
	});
	assert.deepEqual(await heard("SELECT n FROM t WHERE _id = '6b2e5b875224627f900b9102' ORDER BY s DESC LIMIT 5, 2"), {
		filter: { _id: { $eq: id } },
		limit: 7,
		sort: { s: -1 },
	});
	// Rows without a number come last here, but first in MongoDB.
	assert.deepEqual(await heard("SELECT n FROM t WHERE n IN (1, 2) ORDER BY n LIMIT 1"), { filter: { n: { $in: [1, 2] } } });
	assert.deepEqual(await heard("SELECT n FROM t WHERE day = '2024-05-17'"), {
		filter: { day: { $gte: 1715904000000n, $lt: 1715990400000n } },
	});
	assert.deepEqual(await heard("SELECT n FROM t WHERE s LIKE 'a%' AND n = 1 LIMIT 1 SETTINGS mongodb_throw_on_unsupported_query = 0"), {
		filter: { n: { $eq: 1 } },
	});
	assert.match(
		await client.run("SELECT n FROM t WHERE s LIKE 'a%'"),
		/^Code: 48.*Only simple queries are supported, failed to convert expression 's LIKE 'a%''/,
	);
	assert.match(await client.run("SELECT count() FROM t GROUP BY s"), /^Code: 48.*GROUP BY section is not supported/);

	server.heard.length = 0;
	await client.run(
		"INSERT INTO t (_id, n, a) VALUES ('6b2e5b875224627f900b9102', 1, [[1], []]), ('6b2e5b875224627f900b9103', NULL, []), ('6b2e5b875224627f900b9104', 3, [])",
	);
	const sent = server.heard.map(({ documents }) => documents as Document[]);
	assert.deepEqual(
		sent.map((documents) => documents.length),
		[2, 1],
	);
	assert.deepEqual(sent[0]![0], { _id: id, n: 1n, a: [[1], []] });

	const engine = (collection: string): string =>
		`CREATE STREAM ${collection} (n int32, a array(array(int32))) ENGINE = MongoDB('localhost', 'test', '${collection}', '', '')`;
	await client.run(engine("list"), engine("number"));
	assert.equal(
		await client.run("SELECT a FROM list"),
		"Code: 53. DB::Exception: Array a have less dimensions then defined in the schema.: While executing MongoDB. (TYPE_MISMATCH)",
	);
	assert.equal(
		await client.run("SELECT n FROM number"),
		"Code: 53. DB::Exception: Type mismatch, string cannot be converted to number for column n.: While executing MongoDB. (TYPE_MISMATCH)",
	);
	await client.engine.stop();
});

test("a replica set of MongoDB", async () => {
	const set = { setName: "rs", hosts: ["one:1", "two:2"], logicalSessionTimeoutMinutes: 30 };
	const server = new FakeMongo({ 1: { ...set, secondary: true }, 2: { ...set, ismaster: true } }, (command) => {
		if ("insert" in command) return { writeErrors: [{ index: 0, code: 11000, errmsg: "twice" }] };
		return batch([{ id: 1 }]);
	});
	const client = await start(server);
	await client.run(external("id int32", "mongodb://one:1/test?replicaSet=rs"));
	assert.equal(await client.run("SELECT id FROM t"), "1");
	assert.equal(server.connections, 2);
	assert.equal("lsid" in server.heard[0]!, true);
	assert.equal(
		await client.run("INSERT INTO t VALUES (1)"),
		"std::exception. Code: 1001, type: mongocxx::v_noabi::bulk_write_exception, e.what() = twice: generic server error",
	);
	assert.equal(server.heard[1]!.txnNumber, 1n);
	await client.run("DROP STREAM t", external("id int32", "mongodb://one:1/test?replicaSet=other"));
	assert.match(await client.run("SELECT id FROM t"), /No suitable servers found \(`serverSelectionTryOnce` set\): generic server error/);
	await client.engine.stop();
});
