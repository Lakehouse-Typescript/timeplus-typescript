import assert from "node:assert/strict";
import { test } from "node:test";
import { TestClient } from "../system/support.ts";

// All expected values come from Proton 3.0.33.

test("arrays of a nested column that a part does not have are as long as the others", async () => {
	const client = new TestClient();
	await client.run(
		"CREATE STREAM t (id uint64, `n.a` array(nullable(string))) ENGINE = MergeTree ORDER BY id",
		"INSERT INTO t VALUES (1, ['aaa', NULL]) (2, ['ccc']) (3, [])",
		"ALTER STREAM t ADD COLUMN `n.b` array(nullable(string))",
		"INSERT INTO t VALUES (4, [NULL, 'bbb'], ['ddd', NULL])",
	);
	assert.equal(await client.run("SELECT id, n.b FROM t ORDER BY id"), "1\t[NULL,NULL]\n2\t[NULL]\n3\t[]\n4\t['ddd',NULL]");
	assert.equal(await client.run("SELECT id, n.b.size0 FROM t ORDER BY id"), "1\t2\n2\t1\n3\t0\n4\t2");
	assert.equal(await client.run("SELECT id, n.b.null FROM t ORDER BY id"), "1\t[1,1]\n2\t[1]\n3\t[]\n4\t[0,1]");
});
