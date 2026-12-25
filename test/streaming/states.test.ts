/** What the states of aggregations over streams keep: one table for each shard, the hybrid table, and what a checkpoint has of them. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { type LiveOptions, type LiveTest, TestStreams } from "./queries.ts";

const streams = new TestStreams();
await streams.create("s", { i: "int32", k: "string", t: "datetime('UTC')" });
await streams.create("n", { i: "int32", n: "nullable(int32)", k: "string", t: "datetime('UTC')" });
await streams.create("c", { i: "int32", n: "nullable(int32)", k: "string", _tp_delta: "int8" }, "settings mode = 'changelog'");

const start = Date.UTC(2020, 0, 1) / 1000;
const hybrid = " settings default_hash_table='hybrid'";

const rowsOf = (texts: readonly string[]): string[] =>
	texts.flatMap((text) => text.replace(/ ?\{.*\}$/s, "").split(", ")).map((row) => row.replaceAll("2020-01-01 ", ""));

/** The shard of each row, and the row: a number, a key, and the seconds since midnight of 2020-01-01. */
const twoShards = [
	[0, 1, "a", 1],
	[1, 2, "a", 2],
	[0, 3, "b", 3],
	[1, 4, "b", 6],
	[0, 5, "c", 7],
	[1, 6, "a", 13],
	[0, 7, "a", 14],
] as const;

type ShardRow = readonly [shard: number, i: number, k: string, second: number];

async function feed(query: LiveTest, rows: readonly ShardRow[]): Promise<string[]> {
	const texts: string[] = [];
	for (const [input, i, k, second] of rows) texts.push(...(await query.send([[i, k, start + second]], { input })));
	return rowsOf(texts).filter(Boolean);
}

const answer = async (sql: string, options: LiveOptions = {}): Promise<string[]> =>
	feed(await streams.start(sql, { shards: 2, ...options }), twoShards);

test("each shard has groups of its own, which are merged for results in the order of the shards", async () => {
	assert.deepEqual(await answer("select latest(i), earliest(i), count() from s emit on update"), [
		"1 1 1",
		"2 1 2",
		"2 1 3",
		"4 1 4",
		"4 1 5",
		"6 1 6",
		"6 1 7",
	]);
	assert.deepEqual(await answer("select k, sum(i), _tp_delta from s group by k emit changelog on update"), [
		...["a 1 1", "a 1 -1", "a 3 1", "b 3 1", "b 3 -1", "b 7 1", "c 5 1"],
		...["a 3 -1", "a 9 1", "a 9 -1", "a 16 1"],
	]);
});

test("the hybrid table gives only what the shard with the change knows", async () => {
	assert.deepEqual(await answer(`select k, sum(i) from s group by k emit on update${hybrid}`), [
		...["a 1", "a 2", "b 3", "b 4", "c 5", "a 8", "a 8"],
	]);
	assert.deepEqual(await answer(`select k, sum(i), _tp_delta from s group by k emit changelog on update${hybrid}`), [
		...["a 1 1", "a 1 -1", "a 3 1", "b 3 1", "b 3 -1", "b 7 1", "c 5 1"],
		...["a 3 -1", "a 9 1", "a 1 -1", "a 8 1"],
	]);
});

test("a window waits if the shard with the watermark has no window that ends", async () => {
	const sql = "select window_start, count() from tumble(s, t, 5s) group by window_start";
	assert.deepEqual(await answer(sql), ["00:00:00 3", "00:00:05 2"]);
	const query = await streams.start(sql, { shards: 2 });
	assert.deepEqual(
		await feed(query, [
			[0, 1, "a", 1],
			[0, 2, "a", 8],
			[1, 3, "a", 12],
		]),
		[],
	);
	assert.deepEqual(await feed(query, [[0, 4, "a", 11]]), ["00:00:00 1", "00:00:05 1"]);
});

test("pieces of a window stay apart if its times are the only keys and have 32 bits each", async () => {
	const sql = "select window_start, window_end, count() from hop(s, t, 2s, 4s) group by window_start, window_end";
	assert.deepEqual(await answer(sql), [
		"2019-12-31 23:59:58 00:00:02 1",
		"00:00:00 00:00:04 1",
		"00:00:00 00:00:04 2",
		"00:00:02 00:00:06 2",
		"00:00:04 00:00:08 2",
		"00:00:06 00:00:10 2",
	]);
	assert.deepEqual((await answer(sql + hybrid)).slice(0, 2), ["2019-12-31 23:59:58 00:00:02 1", "00:00:00 00:00:04 3"]);
});

test("keys that can be null", async () => {
	const rows = [
		[1, 7, "a", start],
		[2, null, "b", start],
		[3, 3, "c", start],
		[4, 7, "d", start],
	];
	const send = async (sql: string): Promise<string[]> => rowsOf(await (await streams.start(sql)).send(rows));
	assert.deepEqual(await send("select n, count() from n group by n emit on update"), ["7 2", "3 1", "\\N 1"]);
	assert.deepEqual(await send("select n, count() from n partition by n emit on update"), ["7 2", "\\N 1", "3 1"]);
	// Strings are lost when the hybrid table packs keys.
	const packed = await send(`select window_start, k, n, count() from tumble(n, t, 5s) group by window_start, k, n emit on update${hybrid}`);
	assert.deepEqual(packed.sort(), ["00:00:00  3 1", "00:00:00  7 2", "00:00:00  \\N 1"]);
});

test("rows that are taken back", async () => {
	const send = async (sql: string): Promise<string[]> => {
		const query = await streams.start(sql);
		const texts: string[] = [];
		for (const row of [
			[1, 1, "a", 1],
			[1, 1, "a", -1],
			[2, null, "a", 1],
		])
			texts.push(...(await query.send([row])));
		return rowsOf(texts);
	};
	// A group without rows is a new one when it is taken back, so that `max` has no value.
	assert.deepEqual(await send("select count(n), max(n), _tp_delta from c emit changelog on update"), [
		"1 1 1",
		"1 1 -1",
		"0 0 1",
		"0 \\N -1",
		"1 0 1",
	]);
	assert.deepEqual(await send("select k, count(), _tp_delta from c group by k emit changelog on update"), ["a 1 1", "a 1 -1", "a 1 1"]);
	await assert.rejects(send("select count_if(i > 0) from c emit per event"), {
		message: "Method negate is not supported for __count_retract_if",
	});
});

test("the hybrid table refuses some functions and keys", async () => {
	await assert.rejects(answer(`select group_concat(k) from s emit on update${hybrid}`), {
		message: "groupConcat is not supported yet in HybridAggregator since it allocates memory in arena",
	});
	await assert.rejects(answer(`select array_sort([(i, k)]) as pair, count() from s group by pair emit on update${hybrid}`), {
		message: /^Method collectSerializedValueSizes is not supported for tuple\(int32, string\)/,
	});
});

test("a query with more functions goes on with the groups of a checkpoint", async () => {
	for (const settings of ["", hybrid]) {
		const query = (list: string): string => `select ${list} from s emit on update${settings}`;
		const before = await streams.start(query("count()"));
		await feed(before, twoShards.slice(0, 1));
		const states = await before.save();
		const more = await streams.start(query("count(), sum(i)"), { states });
		assert.deepEqual(await feed(more, [[0, 5, "a", 9]]), ["2 5"]);
		// The state of a function is that of the one in the same place.
		const others = await streams.start(query("count(), sum(i + 1)"), { states: await more.save() });
		assert.deepEqual(await feed(others, [[0, 3, "a", 9]]), ["3 9"]);
		await assert.rejects(streams.start(query("count()"), { states: await more.save() }), {
			codeName: "RECOVER_CHECKPOINT_FAILED",
			message: "Failed to recover aggregation checkpoint. Number of aggregation functions are not compatible, checkpointed=2, current=1",
		});
	}
	const grouped = await streams.start("select k, count() from s group by k emit on update");
	await feed(grouped, twoShards.slice(0, 1));
	const states = await grouped.save();
	await assert.rejects(streams.start("select i, count() from s group by i emit on update", { states }), {
		message:
			"Failed to recover aggregation checkpoint. Aggregated data variant type is not compatible, checkpointed=key_string, current=key32_two_level",
	});
	await assert.rejects(streams.start("select k, count() from s group by k", { states }), {
		message: "Failed to recover aggregation checkpoint. Expanded data type is not the same, checkpointed=Updates, current=None",
	});
	await assert.rejects(streams.start("select k, count() from s group by k emit on update", { states, shards: 2 }), {
		message: "Failed to recover aggregation checkpoint. Number of data variants are not the same, checkpointed=1, current=2",
	});
});
