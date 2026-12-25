import assert from "node:assert/strict";
import { test } from "node:test";
import { Server } from "./support.ts";

/**
 * Proton 3.0.33 puts the policy into `PREWHERE`, which new rows of a stream pass by, so it shows rows that should stay hidden. It hides them
 * with `optimize_move_to_prewhere = 0`. Here they are always hidden, so these answers differ from Proton on purpose.
 */
test("a row policy also hides new rows of a stream", async () => {
	const server = new Server();
	await server.prepare(
		"CREATE DATABASE d",
		"CREATE STREAM d.t(a int, b string)",
		"INSERT INTO d.t(a, b) VALUES (1, 'x'), (2, 'y'), (3, 'z')",
		"CREATE USER u",
		"GRANT SELECT, CREATE TEMPORARY TABLE ON *.* TO u",
		"CREATE ROW POLICY p ON d.t USING a > 1 TO u",
	);
	const read = (query: string): Promise<string> => server.as("u", `${query} SETTINGS seek_to = 'earliest'`);
	assert.equal(await read("SELECT a FROM d.t LIMIT 2"), "2\n3");
	assert.equal(await read("SELECT b FROM d.t LIMIT 2"), "y\nz");
	assert.equal(await read("SELECT a, b FROM d.t PREWHERE b != 'z' LIMIT 1"), "2\ty");
	assert.equal(await read("SELECT count() FROM d.t LIMIT 1 EMIT PERIODIC 1s"), "2");
	assert.equal(await read("SELECT _tp_delta, a FROM changelog(d.t, a) LIMIT 2"), "1\t2\n1\t3");
	assert.equal(
		await server.as("u", "EXPLAIN SELECT a FROM d.t"),
		"Expression ((Projection + Before ORDER BY))\n  Filter (Row-level security filter)\n    ReadFromStorageShard (Stream(Dedicated))",
	);
});
