import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { type Address, type Connection, ConnectionError, type ConnectOptions, type Host } from "../../src/connectors/host.ts";
import { MemoryFiles } from "../../src/storage/files.ts";
import { TestClient } from "../system/support.ts";
import { FakeIceberg } from "./fake-iceberg.ts";
import { FakeKafka } from "./fake-kafka.ts";
import { batch, FakeMongo } from "./fake-mongo.ts";
import { FakeMySql } from "./fake-mysql.ts";
import { FakeNats } from "./fake-nats.ts";
import { FakePulsar } from "./fake-pulsar.ts";
import { FakeS3 } from "./fake-s3.ts";

/** The statements of docs/connectors.md, with servers that only act as such. */

/** One machine with the ports of several others. */
class Machines implements Host {
	readonly files = new MemoryFiles();
	readonly environment = {};
	readonly name = "test";
	readonly #byPort: Readonly<Record<number, Host>>;

	constructor(byPort: Readonly<Record<number, Host>>) {
		this.#byPort = byPort;
	}

	fetchWith(): typeof fetch {
		return () => Promise.reject(new Error("There is no HTTP"));
	}

	fullPath(path: string): string {
		return path;
	}

	async connect(address: Address, options: ConnectOptions): Promise<Connection> {
		const host = this.#byPort[address.port];
		if (!host) throw new ConnectionError("refused", "Nobody is there");
		return host.connect(address, options);
	}
}

const page = readFileSync(new URL("../../docs/connectors.md", import.meta.url), "utf8");
const blocks = Array.from(page.matchAll(/^```sql ignore\n(.*?)^```/gms), ([, text]) => text!);
const statements = blocks
	.flatMap((text) => text.split(/;\n/))
	.map((text) => text.trim())
	.filter((text) => text !== "");

/** What the servers that act here are called, and what they let in. */
const names: readonly (readonly [string, string])[] = [
	["user = 'reader', password = 'secret'", "user = 'u', password = 'p'"],
	["region = 'eu-west-1', bucket = 'reports'", "endpoint = 'http://s3.test', bucket = 'bucket'"],
	["http://localhost:8181", "http://catalog.test/"],
	["s3://lake/warehouse", "s3://bucket/w"],
	["http://localhost:9000/lake", "http://s3.test/bucket"],
	["METRICS", "S"],
	["DATABASE lake", "DATABASE ice"],
	["lake.", "ice."],
];

test("the statements of the guide", async () => {
	const kafka = new FakeKafka();
	for (const topic of ["orders", "totals"]) kafka.createTopic(topic, 1);
	const order = (id: number): void =>
		kafka.put("orders", [{ value: `{"id":${id},"customer":"Ada","amount":46.5}`, time: 1_700_000_000_000 + id }]);
	order(1);
	const pulsar = new FakePulsar();
	pulsar.entriesOf("persistent://public/default/readings");
	const nats = new FakeNats();
	const columns = { customers: ["name", "city"], products: ["name"] };
	const mysql = new FakeMySql((query) => {
		const tables = Object.entries(columns).filter(([name]) => !/'(customers|products)'/.test(query) || query.includes(`'${name}'`));
		if (query.includes("INFORMATION_SCHEMA.TABLES")) return tables.map(([name]) => [name, "2024-01-01 00:00:00"]);
		if (!query.includes("INFORMATION_SCHEMA"))
			return [query.includes("city") ? ["Ada", "London"].slice(-query.split("`, `").length) : ["Ada"]];
		return tables.flatMap(([table, all]) => all.map((name) => [table, name, "varchar(10)", "0", "0", "10", null, null, ""]));
	});
	const mongo = new FakeMongo({ 27017: {} }, () => batch([{ name: "Ada", grade: 1 }]));
	const files = new FakeS3();
	files.put("visits/a.csv", "2026-01-01,/,3\n");
	const sent: string[] = [];
	const catalog = new FakeIceberg(files);
	const web = (async (address: string, init: RequestInit = {}) => {
		if (!String(address).startsWith("https://hooks.")) return catalog.fetch(address, init);
		sent.push(String(new Headers(init.headers).get("X-Source")));
		return new Response("ok");
	}) as typeof fetch;
	const host = new Machines({ 9092: kafka, 6650: pulsar, 4222: nats, 3306: mysql, 27017: mongo });
	const client = new TestClient({ host, web: { fetch: web } });
	await client.engine.start();
	// Queries that wait for new rows get some.
	const more = setInterval(order, 100, 2);
	try {
		const run = async (sql: string): Promise<string> => {
			const text = names.reduce((all, [from, to]) => all.replaceAll(from, to), sql);
			return client.run(text.startsWith("SELECT") && !text.includes("table(") ? text.replace(/(?=\s+SETTINGS|$)/, " LIMIT 1") : text);
		};
		const answers: Record<string, string> = {};
		for (const sql of statements) {
			// The other server and Python need programs of their own, which other tests start.
			if (/'timeplus'|countdown/.test(sql)) continue;
			const answer = await run(sql);
			if (sql.startsWith("SELECT")) answers[/FROM (?:table\()?([\w.]+)/.exec(sql)![1]!] = answer;
			else assert.equal(answer, "", sql);
		}
		const { orders_topic: topic = "", raw_orders: raw = "", orders = "", ...rest } = answers;
		assert.match(topic, /^Ada\t[\d.]+$/);
		assert.match(raw, /^Ada\t46\.5(\nAda\t46\.5)*$/);
		assert.match(orders, /^[12]\tLondon$/);
		assert.deepEqual(rest, { "shop.customers": "1", "lake.orders": "1\tAda\t46.5" });
		assert.equal(await run("SELECT name, grade FROM students"), "Ada\t1");
		assert.equal(await run("INSERT INTO alerts_out VALUES ('late')"), "");
		assert.deepEqual(sent, ["orders"]);
		assert.doesNotMatch(await run("SHOW CREATE products"), /password/);
	} finally {
		clearInterval(more);
		await client.engine.stop();
	}
});
