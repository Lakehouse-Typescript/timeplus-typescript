import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { DiskFiles } from "../../src/storage/disk-files.ts";
import { type Files, MemoryFiles } from "../../src/storage/files.ts";
import { FakeIceberg } from "../external/fake-iceberg.ts";
import { FakeS3 } from "../external/fake-s3.ts";
import { TestClient } from "../system/support.ts";

const ICEBERG = `CREATE DATABASE ice ENGINE = Iceberg('http://catalog.test/') SETTINGS warehouse = 's3://bucket/w',
	storage_endpoint = 'http://s3.test/bucket', use_environment_credentials = false, credential = 'k:s'`;

/** Its tables have no place among the files of the engine, so nothing that is done to them may touch those of others. */
async function useTablesWithoutFolder(files: Files): Promise<void> {
	const client = new TestClient({ web: { fetch: new FakeIceberg(new FakeS3()).fetch }, files });
	assert.equal(
		await client.run("CREATE STREAM keep (i int32) ENGINE = MergeTree ORDER BY i", "INSERT INTO keep VALUES (1), (2)", ICEBERG),
		"",
	);
	const isThere = async (after: string): Promise<void> => {
		assert.equal(await client.run("SELECT count() FROM keep"), "2", after);
		assert.ok(files.exists("store"), after);
	};
	for (const create of [
		"CREATE STREAM ice.a (i int32) ENGINE = MergeTree ORDER BY i",
		// Iceberg has no such type, and a CREATE that fails cleans up.
		"CREATE STREAM ice.a (i uint8) ENGINE = MergeTree ORDER BY i",
		"CREATE STREAM ice.a (i uint8) ENGINE = Memory",
		"CREATE STREAM ice.a (i uint8)",
		"CREATE STREAM ice.a (i int32) ENGINE = MergeTree ORDER BY nothing",
		"CREATE STREAM ice.a (i int32) ENGINE = Memory",
		"CREATE STREAM ice.a (i int32) ENGINE = Log",
		"CREATE STREAM ice.a (i int32)",
		"CREATE VIEW ice.a AS SELECT i FROM keep",
		"CREATE MATERIALIZED VIEW ice.a AS SELECT i FROM keep",
		"CREATE DICTIONARY ice.a (i uint64, s string) PRIMARY KEY i SOURCE(NULL()) LAYOUT(FLAT()) LIFETIME(0)",
	]) {
		await client.run(create);
		await isThere(create);
		for (const kind of ["STREAM", "VIEW", "DICTIONARY"]) await client.run(`DROP ${kind} IF EXISTS ice.a`);
		await isThere(`DROP after ${create}`);
	}
	await client.run("DROP DATABASE ice CASCADE");
	await isThere("DROP DATABASE");
}

describe("databases without a folder leave the files of others alone", () => {
	test("in memory", () => useTablesWithoutFolder(new MemoryFiles()));

	test("on the disk", async (t) => {
		const folder = mkdtempSync(join(tmpdir(), "whole-folder-"));
		t.after(() => rmSync(folder, { recursive: true, force: true }));
		await useTablesWithoutFolder(new DiskFiles(folder));
	});

	test("the folder of all files is never removed", (t) => {
		const folder = mkdtempSync(join(tmpdir(), "whole-folder-"));
		t.after(() => rmSync(folder, { recursive: true, force: true }));
		for (const files of [new MemoryFiles(), new DiskFiles(folder)]) {
			files.write("a/b", new Uint8Array([1]));
			assert.throws(() => files.remove(""), /is not removed/);
			assert.ok(files.exists("a/b"));
		}
	});
});
