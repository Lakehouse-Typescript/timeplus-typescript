import assert from "node:assert/strict";
import { createServer } from "node:net";
import { test } from "node:test";
import { NativeRemotes } from "../../src/client/remotes.ts";
import { Throttler } from "../../src/common/throttler.ts";
import { TestClient } from "../system/support.ts";

const servers = (hosts: string, ...key: string[]) =>
	`remote(${[`'${hosts}'`, "system.one", "'proton'", "'proton@t+'", ...key].join(", ")})`;
const two = servers("127.0.0.{1,2}");
const byDummy = servers("127.0.0.{1,2}", "dummy");

test("GLOBAL IN and GLOBAL JOIN with limits", async () => {
	const client = new TestClient();
	const run = (sql: string, settings: string) => client.run(`${sql} SETTINGS ${settings}`);
	const inside = `SELECT count() FROM ${two} WHERE dummy GLOBAL IN (SELECT number FROM numbers(5))`;
	assert.equal(await client.run(inside), "2");
	const error = (reason: string) =>
		`Code: 191. DB::Exception: Limit for IN/JOIN external table exceeded, ${reason}: While executing CreatingSetsTransform. (SET_SIZE_LIMIT_EXCEEDED)`;
	assert.equal(await run(inside, "max_rows_to_transfer = 1"), error("max rows: 1.00, current rows: 5.00"));
	assert.equal(await run(inside, "max_bytes_to_transfer = 10"), error("max bytes: 10.00 B, current bytes: 40.00 B"));
	const local = `SELECT count() FROM ${two} WHERE dummy + 3 IN (SELECT number FROM numbers(5))`;
	assert.equal(await run(local, "max_rows_to_transfer = 1"), "2");
	const always = "prefer_global_in_and_join = 1, max_rows_to_transfer = 1";
	assert.equal(await run(local, always), error("max rows: 1.00, current rows: 5.00"));
	assert.equal(await run(local, `${always}, transfer_overflow_mode = 'break', max_block_size = 2`), "0");
	const join = `SELECT count() FROM ${two} AS a GLOBAL JOIN numbers(4) AS b ON a.dummy = b.number`;
	assert.equal(await run(join, "max_rows_to_transfer = 1"), error("max rows: 1.00, current rows: 4.00"));
	assert.equal(await run(join.replace("GLOBAL", ""), "max_rows_to_transfer = 1"), "2");
});

test("servers that cannot have rows are not asked", async () => {
	const client = new TestClient();
	const run = (sql: string, settings = "force_optimize_skip_unused_shards = 1") =>
		client.run(`${sql} SETTINGS optimize_skip_unused_shards = 1, ${settings}`);
	const refused = (reason: string) => `Code: 507. DB::Exception: ${reason}. (UNABLE_TO_SKIP_UNUSED_SHARDS)`;
	assert.equal(await run(`SELECT shard_num(), shard_count() FROM ${byDummy} WHERE dummy = 0`), "1\t1");
	assert.equal(await run(`SELECT count() FROM ${byDummy} WHERE dummy = 0 AND dummy = 1`), "0");
	assert.equal(await run(`SELECT * FROM ${byDummy}`), refused("Sharding key dummy is not used"));
	assert.equal(await run(`SELECT count() FROM ${two}`), "2");
	assert.equal(await run(`SELECT count() FROM ${two}`, "force_optimize_skip_unused_shards = 2"), refused("No sharding key"));
	const random = servers("127.0.0.{1,2}", "rand()");
	assert.equal(await run(`SELECT * FROM ${random} WHERE dummy = 0`), refused("Sharding key is not deterministic"));
});

test("limits for the exchange with other servers", async () => {
	const client = new TestClient();
	const limit = "Limit for bytes to send or receive over network exceeded. Maximum: 1: While executing Remote. (LIMIT_EXCEEDED)";
	assert.equal(await client.run(`SELECT * FROM ${two} SETTINGS max_network_bytes = 1`), `Code: 290. DB::Exception: ${limit}`);
	const changed =
		"SELECT name, value FROM remote('127.0.0.1', system.settings) WHERE changed AND match(name, 'execution|overflow|skip|result|user') ORDER BY name SETTINGS";
	assert.equal(
		await client.run(
			`${changed} max_execution_time_leaf = 3, timeout_overflow_mode_leaf = 'break', max_memory_usage_for_user = 1000000000`,
		),
		["max_execution_time\t3", "max_execution_time_leaf\t3", "timeout_overflow_mode\tbreak", "timeout_overflow_mode_leaf\tbreak"].join("\n"),
	);
	const nesting = "optimize_skip_unused_shards = 1, optimize_skip_unused_shards_nesting = 1, force_optimize_skip_unused_shards = 1";
	assert.equal(await client.run(`${changed} ${nesting}`), "force_optimize_skip_unused_shards\t1\noptimize_skip_unused_shards_nesting\t1");
	await client.run("CREATE VIEW near AS SELECT dummy FROM remote('127.0.0.1', system.one)");
	await client.run("CREATE VIEW far AS SELECT dummy FROM remote('127.0.0.1', default.near)");
	const deep = "SELECT dummy FROM remote('127.0.0.1', default.far) SETTINGS max_distributed_depth =";
	assert.equal(await client.run(`${deep} 2`), "0");
	assert.match(await client.run(`${deep} 1`), /Maximum distributed depth exceeded/);
});

test("errors of inserts into other servers say how far they came", async () => {
	const client = new TestClient();
	await client.run("CREATE STREAM t (n int32) ENGINE = MergeTree ORDER BY n");
	const answer = await client.run("INSERT INTO FUNCTION remote('127.0.0.1', default.t) (n) SETTINGS max_network_bytes = 2 SELECT 1");
	assert.match(
		answer,
		/^Code: 290\. DB::Exception: Network bandwidth limit for a query exceeded\. Maximum: 2: Insertion status:\nWrote 0 blocks and 0 rows on shard 0 replica 0, 127\.0\.0\.1:8463 \(average \d+ ms per block\)\n\. \(LIMIT_EXCEEDED\)$/,
	);
});

test("servers that say nothing", async () => {
	const silent = createServer((socket) => socket.on("error", () => {}).resume()).listen(0, "127.0.0.1");
	await new Promise((done) => silent.once("listening", done));
	const { port } = silent.address() as { port: number };
	try {
		const client = new TestClient({ remotes: new NativeRemotes() });
		const answer = await client.run(`SELECT * FROM remote('127.0.0.1:${port}', default.t) SETTINGS handshake_timeout_ms = 20`);
		assert.equal(answer.split(`Timeout exceeded while reading from socket (127.0.0.1:${port}, 20 ms): (127.0.0.1:${port})`).length, 4);
	} finally {
		silent.close();
	}
});

test("a throttler", () => {
	const parent = new Throttler({ speed: 50 });
	const throttler = new Throttler({ speed: 100, most: 500, message: "Too much.", parent });
	assert.equal(throttler.take(50), 0);
	assert.ok(Math.abs(throttler.take(50) - 1000) < 50, "the slower one of the two counts");
	assert.ok(Math.abs(throttler.take(300) - 7000) < 100);
	assert.throws(() => throttler.take(200), { codeName: "LIMIT_EXCEEDED", message: "Too much. Maximum: 500" });
});
