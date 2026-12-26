import assert from "node:assert/strict";
import { test } from "node:test";
import { MemoryFiles } from "../../src/storage/files.ts";
import type { MaterializedViewTable } from "../../src/storage/matview/table.ts";
import { StreamClient } from "./client.ts";
import { copyOf } from "./copied-files.ts";

/** Runs a query until it gives what is wanted, for at most 20 seconds. */
async function until(client: StreamClient, sql: string, wanted: string): Promise<void> {
	let answer = "";
	for (const end = Date.now() + 20_000; Date.now() < end; ) {
		answer = await client.run(sql);
		if (answer === wanted) return;
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
	assert.equal(answer, wanted);
}

const viewOf = (client: StreamClient, name: string): MaterializedViewTable =>
	client.engine.catalog.get({ database: "default", name }) as MaterializedViewTable;

test("a view keeps the rows of its query", async () => {
	const client = await StreamClient.start();
	await client.run("CREATE STREAM s (a int32, b string)");
	assert.equal(await client.run("CREATE MATERIALIZED VIEW v AS SELECT a * 2 AS twice, upper(b) AS big FROM s WHERE a > 1"), "");
	await client.run("INSERT INTO s (a, b) VALUES (1, 'x'), (2, 'y')", "INSERT INTO s (a, b) VALUES (3, 'z')");
	await until(client, "SELECT twice, big FROM table(v) ORDER BY twice", "4\tY\n6\tZ");
	assert.equal(viewOf(client, "v").pipeline.status, "Executing");
	await client.engine.stop();
});

test("a view goes on after a restart, with each row once", async () => {
	const client = await StreamClient.start();
	await client.run("CREATE STREAM s (a int32)", "CREATE STREAM t (a int32)");
	assert.equal(await client.run("CREATE MATERIALIZED VIEW v INTO t AS SELECT a FROM s"), "");
	assert.equal(await client.run("CREATE MATERIALIZED VIEW sums AS SELECT sum(a) AS total FROM s EMIT PERIODIC 100ms"), "");
	await client.run("INSERT INTO s (a) VALUES (1), (2)");
	await until(client, "SELECT a FROM table(t) ORDER BY a", "1\n2");
	await client.restart();
	await client.run("INSERT INTO s (a) VALUES (3)");
	await until(client, "SELECT a FROM table(t) ORDER BY a", "1\n2\n3");
	await until(client, "SELECT max(total) FROM table(sums)", "6");
	await client.engine.stop();
});

test("a new view can recover its starting position before the first periodic checkpoint", async (t) => {
	const files = new MemoryFiles();
	const client = await StreamClient.start(files);
	t.after(() => client.engine.stop());
	await client.run("CREATE STREAM s (a int32)", "INSERT INTO s (a) VALUES (80)");
	assert.equal(await client.run("CREATE MATERIALIZED VIEW v AS SELECT sum(a) AS total FROM s EMIT ON UPDATE"), "");
	assert.ok(viewOf(client, "v").pipeline.facts.checkpoint!.epoch > 0);
	await client.run("INSERT INTO s (a) VALUES (100)");
	// Take the files without the final checkpoint of a clean shutdown.
	const recovered = await StreamClient.start(copyOf(files));
	t.after(() => recovered.engine.stop());
	await recovered.run("INSERT INTO s (a) VALUES (5)");
	await until(recovered, "SELECT max(total) FROM table(v)", "105");
});

test("creating a view fails if its first checkpoint cannot be committed", async (t) => {
	class FailingFiles extends MemoryFiles {
		override write(path: string, bytes: Uint8Array): void {
			if (path.startsWith("checkpoint/") && path.endsWith("/committed")) throw new Error("cannot commit checkpoint");
			super.write(path, bytes);
		}
	}
	const client = await StreamClient.start(new FailingFiles());
	t.after(() => client.engine.stop());
	await client.run("CREATE STREAM s (a int32)");
	assert.match(await client.run("CREATE MATERIALIZED VIEW v AS SELECT a FROM s"), /cannot commit checkpoint/);
	assert.equal(await client.run("CREATE MATERIALIZED VIEW v AS SELECT a FROM s SETTINGS checkpoint_interval = -1"), "");
});

test("pause and resume", async () => {
	const client = await StreamClient.start();
	await client.run("CREATE STREAM s (a int32)");
	await client.run("CREATE MATERIALIZED VIEW v AS SELECT a FROM s");
	await client.run("INSERT INTO s (a) VALUES (1)");
	await until(client, "SELECT a FROM table(v) ORDER BY a", "1");
	assert.equal(await client.run("SYSTEM PAUSE MATERIALIZED VIEW v"), "");
	assert.equal(viewOf(client, "v").pipeline.status, "Paused");
	await client.run("INSERT INTO s (a) VALUES (2)");
	assert.equal(await client.run("SYSTEM RESUME MATERIALIZED VIEW v"), "");
	await until(client, "SELECT a FROM table(v) ORDER BY a", "1\n2");
	assert.equal(await client.run("SYSTEM ABORT MATERIALIZED VIEW v"), "");
	assert.match(await client.run("SYSTEM PAUSE MATERIALIZED VIEW v"), /Failed to PAUSE MATERIALIZED VIEW 'default.v'/);
	assert.equal(await client.run("SYSTEM RECOVER MATERIALIZED VIEW v"), "");
	await client.run("INSERT INTO s (a) VALUES (3)");
	// The last checkpoint is the one of the pause, so what came after it is written again.
	await until(client, "SELECT a FROM table(v) ORDER BY a", "1\n2\n2\n3");
	assert.match(await client.run("DELETE FROM v WHERE a = 1"), /DELETE query is not supported for table default.v/);
	assert.match(await client.run("ALTER STREAM v UPDATE a = 1 WHERE a = 2"), /MaterializedView doesn't support mutations/);
	await client.engine.stop();
});

test("a view that skips what it cannot read", async () => {
	const client = await StreamClient.start();
	await client.run("CREATE STREAM s (a string)");
	const settings = "SETTINGS recovery_policy = 'best_effort', enable_dlq = 1";
	assert.equal(await client.run(`CREATE MATERIALIZED VIEW v AS SELECT to_int32(a) AS n FROM s ${settings}`), "");
	await client.run("INSERT INTO s (a) VALUES ('1')", "INSERT INTO s (a) VALUES ('x')", "INSERT INTO s (a) VALUES ('3')");
	await until(client, "SELECT n FROM table(v) ORDER BY n", "1\n3");
	await client.run("SYSTEM FLUSH LOGS");
	const letters = "SELECT database, view_name, messages.sn_range.start, messages.sn_range.end FROM table(system.mat_view_dlq)";
	await until(client, letters, "default\tv\t[2]\t[2]");
	await client.engine.stop();
});

test("a sum that skips what it cannot read", async () => {
	const client = await StreamClient.start();
	await client.run("CREATE STREAM s (a string)");
	const query = "SELECT sum(to_int32(a)) AS n FROM s EMIT PERIODIC 50ms SETTINGS recovery_policy = 'best_effort'";
	assert.equal(await client.run(`CREATE MATERIALIZED VIEW v AS ${query}`), "");
	await client.run("INSERT INTO s (a) VALUES ('1')", "INSERT INTO s (a) VALUES ('x')", "INSERT INTO s (a) VALUES ('3')");
	await until(client, "SELECT max(n) FROM table(v)", "4");
	await client.engine.stop();
});

test("the query of a view can change", async () => {
	const client = await StreamClient.start();
	await client.run("CREATE STREAM s (a int32)");
	await client.run("CREATE MATERIALIZED VIEW v AS SELECT a FROM s");
	await client.run("INSERT INTO s (a) VALUES (1)");
	await until(client, "SELECT a FROM table(v) ORDER BY a", "1");
	assert.equal(await client.run("ALTER VIEW v MODIFY QUERY SELECT a + 10 AS a FROM s"), "");
	await client.run("INSERT INTO s (a) VALUES (2)");
	await until(client, "SELECT a FROM table(v) ORDER BY a", "1\n12");
	assert.match(await client.run("ALTER VIEW v MODIFY QUERY SELECT max(a) AS a FROM s"), /changed the stateful processors/);
	await client.engine.stop();
});

test("dropping a view leaves nothing behind", async () => {
	const client = await StreamClient.start();
	await client.run("CREATE STREAM s (a int32)");
	await client.run("CREATE MATERIALIZED VIEW v AS SELECT a FROM s");
	assert.match(await client.run("DROP STREAM s"), /because some views depend on it: default.v/);
	const { uuid } = viewOf(client, "v").id;
	assert.equal(await client.run("DROP VIEW v"), "");
	assert.equal(await client.run("DROP STREAM s"), "");
	assert.equal(client.files.exists(`store/${uuid}`), false);
	assert.deepEqual(client.files.list("checkpoint"), []);
	await client.engine.stop();
});

test("a view with a LIMIT keeps that many rows", async () => {
	const client = await StreamClient.start();
	await client.run("CREATE STREAM s (id int32, value int32)");
	const query = "SELECT id, sum(value) AS total FROM s GROUP BY id LIMIT 2 EMIT PERIODIC 100ms";
	assert.equal(await client.run(`CREATE MATERIALIZED VIEW v AS ${query}`), "");
	await client.run("INSERT INTO s (id, value) VALUES (1, 1), (2, 2), (3, 3)");
	await until(client, "SELECT count() FROM table(v)", "2");
	const { pipeline } = viewOf(client, "v");
	while (pipeline.status !== "Error") await new Promise((resolve) => setTimeout(resolve, 10));
	await client.run("SYSTEM RECOVER MATERIALIZED VIEW v", "INSERT INTO s (id, value) VALUES (4, 4), (5, 5), (6, 6)");
	await client.restart();
	while (viewOf(client, "v").pipeline.status !== "Error") await new Promise((resolve) => setTimeout(resolve, 10));
	assert.equal(await client.run("SELECT count() FROM table(v)"), "2");
	await client.engine.stop();
});

test("a view can suppress an identical replay without suppressing a later equal aggregate", async (t) => {
	const files = new MemoryFiles();
	const client = await StreamClient.start(files);
	t.after(() => client.engine.stop());
	await client.run("CREATE STREAM s (id int32, n int32)");
	assert.equal(
		await client.run(
			"CREATE MATERIALIZED VIEW v AS SELECT id, sum(n) AS total FROM s GROUP BY id EMIT ON UPDATE SETTINGS deduplicate_view_replay = 1",
		),
		"",
	);
	const read = "SELECT id, total FROM table(v) ORDER BY id, total";
	await client.run("INSERT INTO s (id, n) VALUES (1, 10), (2, 20)");
	await until(client, read, "1\t10\n2\t20");
	const recovered = await StreamClient.start(copyOf(files));
	t.after(() => recovered.engine.stop());
	await recovered.run("INSERT INTO s (id, n) VALUES (1, 0), (3, 30)");
	await until(recovered, read, "1\t10\n1\t10\n2\t20\n3\t30");
});

test("replay protection requires checkpoints and an internal target", async (t) => {
	const client = await StreamClient.start();
	t.after(() => client.engine.stop());
	await client.run("CREATE STREAM s (a int32)", "CREATE STREAM target (a int32)");
	for (const sql of [
		"CREATE MATERIALIZED VIEW one INTO target AS SELECT a FROM s SETTINGS deduplicate_view_replay = 1",
		"CREATE MATERIALIZED VIEW two AS SELECT a FROM s SETTINGS checkpoint_interval = -1, deduplicate_view_replay = 1",
	]) {
		assert.match(await client.run(sql), /deduplicate_view_replay requires/);
	}
});
