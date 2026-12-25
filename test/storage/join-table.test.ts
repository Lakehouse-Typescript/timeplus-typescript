import assert from "node:assert/strict";
import { test } from "node:test";
import { TestClient } from "../system/support.ts";

test("a table with the engine Join keeps no block without a new key", async () => {
	const client = new TestClient();
	const size = "SELECT total_rows, total_bytes FROM system.tables WHERE name = 'j'";
	await client.run("CREATE STREAM j (key uint64, value uint64) ENGINE = Join(ANY, LEFT, key)", "INSERT INTO j SELECT 1, 5");
	const before = await client.run(size);
	assert.equal(await client.run("INSERT INTO j SELECT 1, number FROM numbers(10000)", size), before);
	assert.equal(await client.run("INSERT INTO j SELECT number, 7 FROM numbers(3)", "SELECT join_get('j', 'value', to_uint64(1))"), "5");
	assert.equal(await client.run("SELECT * FROM j ORDER BY key"), "0\t7\n1\t5\n2\t7");
});
