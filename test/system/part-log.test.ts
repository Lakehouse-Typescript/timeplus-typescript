import assert from "node:assert/strict";
import { test } from "node:test";
import { MemoryFiles } from "../../src/storage/files.ts";
import { TestClient } from "./support.ts";

const events = "SELECT event_type, part_name, part_type, rows, merged_from, merge_reason, merge_algorithm, read_rows FROM system.part_log";

test("system.part_log has what happened to parts, and is still there after a restart", async () => {
	const files = new MemoryFiles();
	const client = new TestClient({ files });
	await client.run(
		"CREATE STREAM t (a int32) ENGINE = MergeTree ORDER BY a",
		"INSERT INTO t VALUES (1), (2)",
		"INSERT INTO t VALUES (3)",
		"OPTIMIZE STREAM t FINAL",
	);
	assert.equal(await client.run(events), "");
	const expected = [
		"NewPart\tall_1_1_0\tCompact\t2\t[]\tNotAMerge\tUndecided\t0",
		"NewPart\tall_2_2_0\tCompact\t1\t[]\tNotAMerge\tUndecided\t0",
		"MergePartsStart\tall_1_2_1\tUnknown\t0\t['all_1_1_0','all_2_2_0']\tRegularMerge\tUndecided\t0",
		"MergeParts\tall_1_2_1\tCompact\t3\t['all_1_1_0','all_2_2_0']\tRegularMerge\tHorizontal\t3",
	].join("\n");
	assert.equal(await client.run("SYSTEM FLUSH LOGS", `${events} ORDER BY event_time_microseconds`), expected);
	await client.engine.stop();
	const later = new TestClient({ files });
	await later.engine.start();
	assert.equal(await later.run(`${events} ORDER BY event_time_microseconds`), expected);
	await later.engine.stop();
});
