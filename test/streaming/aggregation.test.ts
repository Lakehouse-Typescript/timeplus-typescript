import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { type LiveTest, TestStreams } from "./queries.ts";

const streams = new TestStreams();
await streams.create("s", { i: "int32", k: "string", t: "datetime('UTC')" });
await streams.create("c", { i: "int32", k: "string", _tp_delta: "int8" }, "settings mode = 'changelog'");

const start = Date.UTC(2020, 0, 1) / 1000;
type Row = readonly [number, string, number];
/** Rows with the seconds since midnight of 2020-01-01. */
const at = (...rows: readonly Row[]) => rows.map(([i, k, second]) => [i, k, start + second] as const);

/** Lets the time stand still but for what the test adds to it. */
function stopTime(context: { after(end: () => void): void }): { add(milliseconds: number): void } {
	let now = 1000;
	const clocks = [mock.method(performance, "now", () => now), mock.method(Date, "now", () => 1_600_000_000_000 + now)];
	context.after(() => {
		for (const clock of clocks) clock.mock.restore();
	});
	return { add: (milliseconds) => (now += milliseconds) };
}

const rowsOf = (texts: readonly string[]): string[] => texts.flatMap((text) => text.replace(/ ?\{.*\}$/s, "").split(", ")).filter(Boolean);

/** All rows that a query gives for some chunks. */
async function answer(sql: string, ...chunks: readonly (readonly Row[])[]): Promise<string[]> {
	const query = await streams.start(sql);
	const texts: string[] = [];
	for (const rows of chunks) texts.push(...(await query.send(at(...rows))));
	return rowsOf(texts).map((row) => row.replaceAll("2020-01-01 ", ""));
}

const two = [
	[
		[1, "a", 0],
		[2, "b", 1],
		[3, "a", 4],
	],
	[
		[1, "a", 7],
		[2, "b", 3],
	],
	[[1, "a", 27]],
] as const;

test("windows give their results when they close", async () => {
	assert.deepEqual(await answer("select window_start, k, count(), sum(i) from tumble(s, t, 5s) group by window_start, k", ...two), [
		"00:00:00 a 2 4",
		"00:00:00 b 2 4",
		"00:00:05 a 1 1",
	]);
	assert.deepEqual(
		await answer("select window_end, k, count(), sum(i) from hop(s, t, 2s, 4s) group by window_end, k", ...two.slice(0, 2)),
		["00:00:02 a 1 1", "00:00:02 b 1 2", "00:00:04 a 1 1", "00:00:04 b 1 2", "00:00:06 a 1 3"],
	);
	assert.deepEqual(
		await answer("select window_start, window_end, k, sum(i) from session(s, t, 5s) group by window_start, window_end, k", ...two),
		["00:00:00 00:00:25 a 5", "00:00:00 00:00:25 b 2"],
	);
});

test("values that are equally frequent change places when the pieces of a window are put together", async () => {
	const rows: (readonly Row[])[] = [
		[
			[1, "b", 2],
			[1, "a", 2],
			[1, "c", 3],
		],
		[
			[1, "a", 4],
			[1, "c", 5],
		],
		[[1, "a", 12]],
	];
	const query = (columns: string): string =>
		`select ${columns}, array_string_concat(top_k(k, 3)) from hop(s, t, 2s, 6s) group by ${columns}`;
	assert.deepEqual((await answer(query("window_start, window_end"), ...rows)).slice(1), [
		"00:00:00 00:00:06 cab",
		"00:00:00 00:00:06 ca",
		"00:00:02 00:00:08 cab",
		"00:00:02 00:00:08 ca",
		"00:00:04 00:00:10 ac",
	]);
	assert.deepEqual((await answer(query("window_start"), ...rows)).slice(1), ["00:00:00 cab", "00:00:02 cab", "00:00:04 ac"]);
});

test("rows of windows that are closed are left out", async () => {
	const sql = "select window_start, count() from tumble(s, t, 5s) group by window_start";
	assert.deepEqual(await answer(sql, [[1, "a", 12]], [[1, "a", 4]], [[1, "a", 11]], [[1, "a", 15]]), ["00:00:10 2"]);
});

test("the watermark waits for DELAY", async () => {
	const sql = "select window_start, count() from tumble(s, t, 5s) group by window_start emit after window close with delay 2s";
	assert.deepEqual(await answer(sql, [[1, "a", 1]], [[1, "a", 6]], [[1, "a", 3]], [[1, "a", 7]]), ["00:00:00 2"]);
});

test("PERIODIC looks at the time, not at the rows", async (context) => {
	const time = stopTime(context);
	const query = await streams.start("select k, count(), emit_version() from s group by k emit periodic 2s");
	assert.deepEqual(await query.send(at([1, "a", 0], [2, "b", 0])), []);
	time.add(1999);
	assert.deepEqual(await query.tick(), []);
	time.add(1);
	assert.deepEqual(rowsOf(await query.tick()).sort(), ["a 1 0", "b 1 0"]);
	time.add(2000);
	assert.deepEqual(rowsOf(await query.tick()), []);
	time.add(1000);
	await query.send(at([1, "a", 0]));
	time.add(1000);
	assert.deepEqual(rowsOf(await query.tick()).sort(), ["a 2 1", "b 1 1"]);
});

test("ON UPDATE gives only the groups that changed", async () => {
	const chunks = [
		[
			[1, "a", 0],
			[2, "b", 1],
			[3, "a", 4],
		],
		[
			[1, "c", 5],
			[2, "b", 6],
		],
		[[0, "a", 6]],
	] as const;
	assert.deepEqual(await answer("select k, sum(i) from s group by k emit on update", ...chunks), ["b 2", "a 4", "c 1", "b 4", "a 4"]);
	assert.deepEqual(await answer("select count() from s emit on update", ...chunks), ["3", "5", "6"]);
	assert.deepEqual(
		await answer("select window_start, k, sum(i) from tumble(s, t, 5s) group by window_start, k emit on update", ...chunks),
		["00:00:00 a 4", "00:00:00 b 2", "00:00:05 b 2", "00:00:05 c 1", "00:00:05 a 0"],
	);
});

test("EMIT CHANGELOG takes results back that have changed", async () => {
	assert.deepEqual(
		await answer("select k, count(), _tp_delta from s group by k emit changelog on update", [[1, "a", 0]], [[1, "a", 0]], [[1, "b", 0]]),
		["a 1 1", "a 1 -1", "a 2 1", "b 1 1"],
	);
	assert.deepEqual(await answer("select count(), _tp_delta from s emit changelog on update", [[1, "a", 0]], [[1, "a", 0]]), [
		"1 1",
		"1 -1",
		"2 1",
	]);
});

test("a change that a filter takes away can give the last result once more", async () => {
	const results = async (select: string, shards: number) => {
		const query = await streams.start(`select ${select}`, { shards });
		const texts = await query.send([[7, "b", 1]], { input: 0 });
		texts.push(...(await query.send([[-1, "a", -1]], { input: 0, consecutive: true, avoidWatermark: true })));
		texts.push(...(await query.send([[-3, "a", 1]], { input: 0 })));
		texts.push(...(await query.send([[3, "a", 1]], { input: 0 })));
		return rowsOf(texts);
	};
	const hybrid = "settings default_hash_table = 'hybrid'";
	const all = "count(), sum(i) from c where i > 0 emit on update";
	assert.deepEqual(await results(all, 1), ["1 7", "2 10"]);
	assert.deepEqual(await results(all, 2), ["1 7", "1 7", "2 10"]);
	assert.deepEqual(await results(`${all} ${hybrid}`, 1), ["1 7", "1 7", "2 10"]);
	const changes = "count(), sum(i), _tp_delta from c where i > 0 emit changelog on update";
	assert.deepEqual(await results(changes, 1), ["1 7 1", "1 7 -1", "2 10 1"]);
	assert.deepEqual(await results(`${changes} ${hybrid}`, 1), ["1 7 1", "1 7 1", "1 7 -1", "2 10 1"]);
	const groups = "k, sum(i), _tp_delta from c where i > 0 group by k emit changelog on update";
	assert.deepEqual(await results(groups, 1), ["b 7 1", "a 3 1"]);
	assert.deepEqual(await results(`${groups} ${hybrid}`, 1), ["b 7 1", "b 7 1", "a 3 1"]);
});

test("groups that lost more rows than they had stay, and those without any start anew in the hybrid table", async () => {
	const steps: Row[][] = [
		[
			[5, "a", -1],
			[3, "b", 1],
		],
		[[4, "a", -1]],
		[
			[5, "a", 1],
			[4, "a", 1],
		],
		[[1, "a", 1]],
		[[3, "b", -1]],
		[[3, "b", -1]],
	];
	const results = async (select: string) => {
		const query = await streams.start(`select ${select}`, { shards: 1 });
		const texts: string[] = [];
		for (const rows of steps) texts.push(...(await query.send(rows, { input: 0 })));
		return rowsOf(texts).map((row) => row.replace("184467440737095516", "-"));
	};
	const hybrid = "settings default_hash_table = 'hybrid'";
	const all = "count(), sum(i), _tp_delta from c emit changelog on update";
	const rest = ["-15 -6 1", "-15 -6 -1", "1 3 1", "1 3 -1", "2 4 1", "2 4 -1", "1 1 1", "1 1 -1", "0 -2 1"];
	assert.deepEqual(await results(all), ["0 -2 1", "0 0 -1", ...rest]);
	assert.deepEqual(await results(`${all} ${hybrid}`), ["0 -2 1", "0 -2 -1", ...rest]);
	const sums = "k, count(), sum(i), _tp_delta from c group by k emit changelog on update";
	const changes = ["b 1 3 1", "a -15 -5 1", "a -15 -5 -1", "a -14 -9 1", "a -14 -9 -1", "a 1 1 1", "b 1 3 -1", "b -15 -3 1"];
	assert.deepEqual(await results(sums), changes);
	const largest = "k, max(i), _tp_delta from c group by k emit changelog on update";
	assert.deepEqual(await results(largest), ["b 3 1", "a 0 1", "a 0 -1", "a 0 1", "a 0 -1", "a 5 1", "b 3 -1", "b 0 1"]);
	assert.deepEqual(await results(`${largest} ${hybrid}`), ["b 3 1", "a 0 1", "a 0 -1", "a 0 1", "a 1 1", "b 0 1"]);
});

test("a window adds floating point numbers one after the other, as if it were any other key", async () => {
	const chunks = [
		[78, 50, 192],
		[15, 420, -90, 162],
		[-60, 420],
	].map((values) => values.map((i): Row => [i, "a", 1]));
	assert.deepEqual(
		await answer("select window_start, sum(i / 30) from tumble(s, t, 5s) group by window_start", ...chunks, [[1, "a", 20]]),
		["00:00:00 39.56666666666667"],
	);
});

test("PER EVENT gives a result for each row", async () => {
	const rows: Row[] = [
		[1, "a", 0],
		[2, "b", 1],
		[3, "a", 4],
	];
	assert.deepEqual(await answer("select k, sum(i), emit_version() from s group by k emit per event", rows), ["a 1 0", "b 2 1", "a 4 2"]);
	assert.deepEqual(await answer("select sum(i) from s emit per event", rows), ["1", "3", "6"]);
});

test("each group of PARTITION BY has its own watermark", async () => {
	const sql = "select window_start, k, count() from tumble(s, t, 5s) partition by k group by window_start";
	assert.deepEqual(await answer(sql, [[1, "a", 1]], [[1, "b", 20]], [[1, "a", 2]], [[1, "a", 6]], [[1, "b", 25]]), [
		"00:00:00 a 2",
		"00:00:20 b 1",
	]);
});

test("deleted rows are taken out of the groups", async () => {
	const query = await streams.start("select k, count(), sum(i) from c group by k emit on update");
	assert.deepEqual(
		rowsOf(
			await query.send([
				[1, "a", 1],
				[5, "a", 1],
				[2, "b", 1],
			]),
		).sort(),
		["a 2 6", "b 1 2"],
	);
	assert.deepEqual(
		rowsOf(
			await query.send([
				[5, "a", -1],
				[2, "b", -1],
			]),
		),
		["a 1 1", "b 0 0"],
	);
});

test("a window closes when the watermarks of all shards have passed it", async () => {
	const query = await streams.start("select window_start, count() from tumble(s, t, 5s) group by window_start", { shards: 2 });
	assert.deepEqual(rowsOf(await query.send(at([1, "a", 1], [1, "a", 6]), { input: 0 })), []);
	assert.deepEqual(rowsOf(await query.send(at([1, "b", 2]), { input: 1 })), []);
	assert.deepEqual(rowsOf(await query.send(at([1, "b", 5]), { input: 1 })), ["2020-01-01 00:00:00 2"]);
});

const kept = [
	"select window_start, k, count(), sum(i) from tumble(s, t, 5s) group by window_start, k",
	"select window_start, k, avg(i) from hop(s, t, 2s, 6s) group by window_start, k",
	"select window_start, window_end, k, group_array(i) from session(s, t, 3s) group by window_start, window_end, k",
	"select window_start, k, max(i) from session(s, t, 3s, 10s, [i = 1, i = 3)) partition by k group by window_start",
	"select window_start, window_end, min(i) from tumble(s, t, 5s) group by window_start, window_end emit after window close with delay 2s",
	"select window_start, k, count(), emit_version() from tumble(s, t, 5s) group by window_start, k emit on update",
	"select k, count(), max(i), emit_version() from s group by k emit on update",
	"select k, count(), max(i), _tp_delta from s group by k emit changelog on update",
	"select count(), uniq_exact(k), _tp_delta from s emit changelog on update",
	"select k, count(), sum(i) from s partition by k emit on update",
	"select k, sum(i), emit_version() from s group by k emit per event",
	"select window_start, count() from tumble(s, t, 5s) partition by k group by window_start emit on update",
	"select k, count() from s group by k emit after session close identified by t with maxspan 4s and timeout 100s " +
		"settings default_hash_table = 'hybrid'",
	"select k, lag(i), lags(i, 1, 3), neighbor(k, -2, 'none'), row_number(), monotonic(7) from s",
	"select k, lag(i, 2), row_number() from s partition by k",
	"select k, i from s where i > lag(i)",
	"select k, c, lag(c) from (select k, sum(i) as c from s partition by k emit on update)",
	"select distinct i from s",
	"select k, i from s limit 2 offset 1 by k",
	"select i from s limit 29 offset 4",
	"select i from s offset 5",
];

test("stateful functions go on from chunk to chunk, for each group of PARTITION BY alone", async () => {
	const chunks: Row[][] = [
		[
			[1, "a", 0],
			[2, "b", 0],
			[3, "a", 0],
		],
		[[4, "b", 0]],
		[[5, "a", 0]],
	];
	assert.deepEqual(await answer("select i, lag(i), lags(i, 1, 2), neighbor(i, -2, 9), row_number() from s", ...chunks), [
		"1 0 [0,0] 9 0",
		"2 1 [1,0] 9 1",
		"3 2 [2,1] 1 2",
		"4 3 [3,2] 2 3",
		"5 4 [4,3] 3 4",
	]);
	assert.deepEqual((await answer("select k, i, lag(i), monotonic(5) from s partition by k", ...chunks)).sort(), [
		"a 1 0 5",
		"a 3 1 6",
		"a 5 3 7",
		"b 2 0 5",
		"b 4 2 6",
	]);
});

test("groups of groups give one result for the rows that rowify makes of a chunk, if there are several shards", async () => {
	const sql = "select k, count(), max(a) from (select k, sum(i) as a from rowify(s) group by k emit on update) group by k emit on update";
	const rows = at([1, "a", 0], [2, "b", 0], [3, "a", 0]);
	const one = await streams.start(sql);
	assert.deepEqual(rowsOf(await one.send(rows)), ["a 1 1", "b 1 2", "a 1 4"]);
	const two = await streams.start(sql, { shards: 2 });
	assert.deepEqual(rowsOf(await two.send(rows, { input: 1 })), ["b 1 2", "a 1 4"]);
	const windows = await streams.start("select window_start, sum(i) from tumble(rowify(s), t, 5s) group by window_start", { shards: 2 });
	await windows.send(at([1, "a", 7], [1, "a", 13]), { input: 1 });
	assert.deepEqual(rowsOf(await windows.send(at([2, "a", 8], [2, "a", 12]), { input: 0 })), ["2020-01-01 00:00:05 3"]);
});

test("a query that goes on after a checkpoint gives the same as one that was never stopped", async (context) => {
	stopTime(context);
	const chunks: Row[][] = [];
	for (let n = 0; n < 12; n++) {
		chunks.push(
			Array.from({ length: 1 + ((n * 7) % 4) }, (_, i) => [(n * 5 + i * 3) % 7, "abc"[(n + i * i) % 3]!, n * 2 + ((i * 5) % 4)] as const),
		);
	}
	const send = async (query: LiveTest, some: readonly Row[][]): Promise<string[]> => {
		const texts: string[] = [];
		for (const rows of some) texts.push(...(await query.send(at(...rows))));
		return texts;
	};
	for (const sql of kept) {
		const whole = await streams.start(sql);
		const expected = await send(whole, chunks);
		assert.ok(rowsOf(expected).length > 0, sql);
		for (let cut = 0; cut <= chunks.length; cut += 3) {
			const first = await streams.start(sql);
			const texts = await send(first, chunks.slice(0, cut));
			const second = await streams.start(sql, { states: await first.save() });
			texts.push(...(await send(second, chunks.slice(cut))));
			assert.deepEqual(texts, expected, `${sql}, stopped after ${cut}`);
		}
	}
});
