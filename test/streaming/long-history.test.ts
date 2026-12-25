import assert from "node:assert/strict";
import { test } from "node:test";
import { StreamClient } from "../stream/client.ts";
import { LiveQuery } from "../streaming-join/live.ts";

// The end of the old rows must come behind all of them, or a window counts those of later parts as late.

const windows = 6;
const perWindow = 1000;

test("windows get the old rows of all parts before the new ones", async (t) => {
	const client = await StreamClient.start();
	t.after(() => client.engine.stop());
	await client.run("CREATE STREAM s (i uint32) SETTINGS max_bytes_to_merge_at_max_space_in_pool = 1");
	const start = "to_datetime64('2026-01-01 00:00:00', 3, 'UTC')";
	for (let part = 0; part < windows; part++) {
		const rows = `SELECT number, ${start} + INTERVAL (number + ${part * perWindow}) * 10 millisecond FROM numbers(${perWindow})`;
		await client.fill("s", `INSERT INTO s (i, _tp_time) ${rows}`);
	}
	const query = "SELECT to_unix_timestamp(window_start) % 60 AS w, count() FROM tumble(s, 10s) GROUP BY window_start";
	const live = await LiveQuery.start(client, `${query} SETTINGS seek_to = 'earliest', max_block_size = 300`);
	await client.run(`INSERT INTO s (i, _tp_time) VALUES (1, ${start} + INTERVAL 1 minute + INTERVAL 11 second)`);
	const expected = Array.from({ length: windows }, (_, i) => `${i * 10} ${perWindow}`);
	for (let i = 0; i < 40 && live.rows.length < windows && !live.error; i++) await LiveQuery.settle([live], 100);
	assert.deepEqual(live.error || live.rows.slice(0, windows), expected);
	await live.stop();
});
