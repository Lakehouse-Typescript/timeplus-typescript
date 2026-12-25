import assert from "node:assert/strict";
import { test } from "node:test";
import type { StreamTable } from "../../src/storage/stream/table.ts";
import { Collector } from "../../src/storage/system/collector.ts";
import { TestClient } from "../system/support.ts";

// Names, dimensions and numbers of rows are those of Proton 3.0.33.

const states = `SELECT name, dimension, state_name, state_string_value, state_value FROM table(system.introspection_state_log)
	WHERE database = 'default' AND state_name IN ('applied_sn', 'committed_sn', 'status', 'processed_sn', 'end_sn', 'element_count')
	ORDER BY name, dimension, state_name`;
const traffic = `SELECT name, trim(TRAILING '\\0' FROM to_string(type)), external_ingress, sum(read_rows), sum(written_rows)
	FROM table(system.stream_metric_log) GROUP BY name, type, external_ingress ORDER BY name, type, external_ingress`;

test("a server writes down the states of its tables, and what goes into and out of them", async (t) => {
	const client = new TestClient();
	const { engine } = client;
	t.after(() => engine.stop());
	const collector = new Collector(engine);
	await client.run(
		"CREATE STREAM s (id int)",
		"CREATE MATERIALIZED VIEW v AS SELECT id FROM s WHERE id > 2",
		"CREATE DICTIONARY d (id uint64, x string) PRIMARY KEY id SOURCE(NULL()) LAYOUT(FLAT()) LIFETIME(0)",
		"SYSTEM RELOAD DICTIONARY d",
		"INSERT INTO s (id) VALUES (1), (10)",
		"INSERT INTO s (id) VALUES (11)",
	);
	const wanted = "SELECT id FROM v LIMIT 2 SETTINGS seek_to = 'earliest'";
	assert.equal(await client.run(wanted), "10\n11");
	// The view tells what it has read each time that its source is silent.
	await new Promise((resolve) => setTimeout(resolve, 300));
	collector.collectStates();
	collector.collectTraffic();
	collector.collectTraffic();
	await engine.flushLogs();
	for (const name of ["introspection_state_log", "stream_metric_log"]) {
		await (engine.catalog.find({ database: "system", name }) as StreamTable).flush();
	}
	const found = (await client.run(states)).split("\n");
	assert.ok(found.includes("d\tdict\telement_count\t\t0"), found.join("\n"));
	assert.ok(found.includes("v\tmaterialized_view\tstatus\tExecuting\t0"));
	assert.ok(found.includes("v\tstream=default.s,shard=0\tend_sn\t\t2"));
	assert.ok(found.includes("v\tstream=default.s,shard=0\tprocessed_sn\t\t2"));
	assert.ok(found.includes("s\t0\tcommitted_sn\t\t2"));
	const rows = (await client.run(traffic)).split("\n");
	assert.deepEqual(
		rows.filter((row) => /^[sv]\t/.test(row)),
		[
			"s\tStream\tfalse\t3\t3",
			"s\tStream\ttrue\t0\t3",
			"v\tMaterializedView\tfalse\t3\t2",
			"v\tMaterializedView\ttrue\t2\t0",
			"v\tStream\tfalse\t2\t2",
		],
	);
});
