/** States that leave the memory with the hybrid table, and are forgotten after a while. Answers with expiry are those of Proton 3.0.33. */
import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { ByteReader, ByteWriter } from "../../src/common/bytes.ts";
import { MemoryFiles } from "../../src/storage/files.ts";
import { ColdIndex } from "../../src/streaming/cold/cold-index.ts";
import { ColdStore } from "../../src/streaming/cold/cold-store.ts";
import { Buffers, Expiry, fileOptions } from "../../src/streaming/cold/expiry.ts";
import { KeyRange } from "../../src/streaming/cold/key-range.ts";
import { Recency } from "../../src/streaming/cold/recency.ts";
import { StateFiles } from "../../src/streaming/cold/state-files.ts";
import { WaitingList } from "../../src/streaming/cold/waiting-list.ts";
import { ChunkSource, headerOf } from "./chunks.ts";
import { type LiveTest, TestStreams } from "./queries.ts";

const streams = new TestStreams();
await streams.create("s", { k: "string", i: "int32", t: "datetime('UTC')" });

const start = Date.UTC(2020, 0, 1) / 1000;
const hybrid = (more: string): string => ` settings default_hash_table = 'hybrid', ${more}`;

/** The rows of all chunks, without what the tests do not ask for. */
const rowsOf = (texts: readonly string[]): string[] => texts.flatMap((text) => text.replace(/ ?\{.*\}$/s, "").split(", ")).filter(Boolean);

function stopTime(context: TestContext) {
	let now = start * 1000;
	context.mock.method(Date, "now", () => now);
	context.mock.method(performance, "now", () => now - start * 1000);
	return {
		get now() {
			return now;
		},
		moveTo(milliseconds: number) {
			now = start * 1000 + milliseconds;
		},
	};
}

/** Rows with some keys, one second after the other. */
const rows = (...keys: readonly string[]) => keys.map((k, i) => [k, i, start + i] as const);

const queries = [
	"select k, count(), sum(i), group_array(i), top_k(2)(i), uniq(i) from s group by k emit on update",
	"select k, count(), max(i), _tp_delta from s group by k emit changelog on update",
	"select k, count(), avg(i) from s group by k emit periodic 1s",
	"select k, count(), arg_max(k, i) from s group by k emit periodic 1s repeat",
	"select window_start, k, count(), min(i) from tumble(s, t, 5s) group by window_start, k emit on update",
	"select k, count(), sum(i) from s group by k emit after session close identified by t with maxspan 2s and timeout 2s",
];

test("results do not depend on how many keys stay in memory", async (context) => {
	const time = stopTime(context);
	const names = Array.from({ length: 60 }, (_, i) => `k${(i * i) % 23}`);
	for (const sql of queries) {
		const answers: string[] = [];
		for (const hot of [0, 1, 4, 100]) {
			time.moveTo(0);
			const options = hybrid(`max_hot_keys = ${hot}`);
			const texts: string[] = [];
			let query = await streams.start(sql + options);
			for (let from = 0, now = 0; from < names.length; from += 6) {
				texts.push(...rowsOf(await query.send(rows(...names.slice(from, from + 6)))).sort());
				time.moveTo((now += 700));
				texts.push(...rowsOf(await query.tick()).sort());
				if (from % 18 !== 0) continue;
				const states = await query.save();
				await query.end();
				query = await streams.start(sql + options, { states });
			}
			answers.push(texts.join("\n"));
			await query.end();
		}
		assert.ok(answers[0]!.length > 100, sql);
		for (const other of answers.slice(1)) assert.equal(other, answers[0], sql);
	}
});

test("a session that begins right after another one of its key does not wait for the timeout if its key comes first", async (context) => {
	const time = stopTime(context);
	const query = await streams.start(
		"with x as (select k, i, t, i > 0 as a, i < 0 as b from s) select k, group_array(i) from x group by k " +
			`emit after session close identified by (t, a, b) with maxspan 2s and timeout 2s${hybrid("max_hot_keys = 100")}`,
	);
	const send = async (...values: readonly [string, number][]) => rowsOf(await query.send(values.map(([k, i]) => [k, i, start])));
	assert.deepEqual(await send(["a", 1], ["a", 2], ["b", 3], ["c", 4], ["c", 5]), ["a [1]", "c [4]"]);
	time.moveTo(2600);
	assert.deepEqual(await send(["d", 1]), ["b [3]", "c [5]"]);
	time.moveTo(5200);
	assert.deepEqual(await send(["a", -1], ["c", -1]), ["a [2,-1]", "c [-1]", "d [1]"]);
	await query.end();
});

/** Sends rows as a program did it to a materialized view of Proton that made a checkpoint in each second. Gives the counts of `a` to `d`. */
async function followView(query: LiveTest, time: ReturnType<typeof stopTime>, rounds: number): Promise<string[]> {
	const texts = await query.send(rows("a", "b", "c", "d"));
	let nextSave = 600;
	for (let round = 0; round < rounds; round++) {
		const now = 1100 + round * 1410;
		for (; nextSave <= now; nextSave += 1000) {
			time.moveTo(nextSave);
			await query.save();
		}
		time.moveTo(now);
		texts.push(...(await query.send(rows(`x${round}`, "abcd"[round % 4]!))));
	}
	return rowsOf(texts).filter((row) => /^[a-d] /.test(row));
}

test("keys start anew if they were not in memory for longer than aggregate_state_ttl_sec, but only when files are put together", async (context) => {
	const time = stopTime(context);
	const sql = "select k, count() from s group by k emit on update";
	const some = await streams.start(sql + hybrid("max_hot_keys = 2, aggregate_state_ttl_sec = 3"));
	assert.deepEqual((await followView(some, time, 13)).slice(4), [
		...["a 2", "b 2", "c 2", "d 1", "a 1", "b 3", "c 3", "d 1", "a 2", "b 4", "c 4", "d 1", "a 1"],
	]);
	time.moveTo(0);
	const all = await streams.start(sql + hybrid("max_hot_keys = 100, aggregate_state_ttl_sec = 3"));
	assert.deepEqual((await followView(all, time, 11)).slice(4), [
		"a 2",
		"b 2",
		"c 2",
		"d 2",
		"a 3",
		"b 3",
		"c 3",
		"d 3",
		"a 4",
		"b 4",
		"c 4",
	]);
	// What has not changed for a while is forgotten when the query goes on with a checkpoint.
	time.moveTo(17_000);
	const states = await all.save();
	time.moveTo(22_000);
	const next = await streams.start(sql + hybrid("max_hot_keys = 100, aggregate_state_ttl_sec = 3"), { states });
	assert.deepEqual(rowsOf(await next.send(rows("a", "x1", "x2"))), ["a 1", "x1 1", "x2 1"]);
});

test("a full buffer becomes a file when the next groups are moved out", async (context) => {
	const time = stopTime(context);
	const sql = "select k, count() from s group by k emit on update";
	for (const [options, counts] of [
		["", ["a 2", "b 2", "c 2", "d 2", "a 3"]],
		[", kv_options = 'write_buffer_size=64KB;level0_file_num_compaction_trigger=1x;x=y'", ["a 2", "b 2", "c 1", "d 1", "a 1"]],
		[", kv_options = 'write_buffer_size=64KB;level0_file_num_compaction_trigger=one'", ["a 2", "b 2", "c 2", "d 2", "a 3"]],
	] as const) {
		const query = await streams.start(sql + hybrid(`max_hot_keys = 2, aggregate_state_ttl_sec = 2${options}`));
		time.moveTo(0);
		await query.send(rows("a", "b", "c", "d"));
		const seen: string[] = [];
		for (let round = 0; round < counts.length; round++) {
			time.moveTo(round * 2000 + 1000);
			await query.send(rows(...Array.from({ length: 5000 }, (_, i) => `f_${round}_${i}`)));
			time.moveTo(round * 2000 + 1700);
			seen.push(...rowsOf(await query.send(rows("abcd"[round % 4]!))));
		}
		assert.deepEqual(seen, counts, options);
	}
});

test("options of RocksDB count only if all of them can be read", () => {
	const defaults = { bufferBytes: 64 * 2 ** 20, mostFiles: 4 };
	assert.deepEqual(fileOptions(""), defaults);
	assert.deepEqual(fileOptions("write_buffer_size=1MB; level0_file_num_compaction_trigger = 2"), { bufferBytes: 2 ** 20, mostFiles: 2 });
	assert.deepEqual(fileOptions("write_buffer_size=5"), { bufferBytes: 2 ** 16, mostFiles: 4 });
	assert.deepEqual(fileOptions("write_buffer_size=1M;level0_file_num_compaction_trigger=two"), defaults);
	assert.equal(fileOptions("disable_auto_compactions=true").mostFiles, Number.POSITIVE_INFINITY);
});

test("age counts from the last time that files were put together", () => {
	let now = 100_000;
	const buffers = new Buffers("write_buffer_size=64K;level0_file_num_compaction_trigger=2");
	const [expiry, forever] = [new Expiry(buffers, 10, () => now), new Expiry(buffers, 0, () => now)];
	const range = (first: number, last: number): KeyRange => new KeyRange(Uint8Array.of(first), Uint8Array.of(last));
	expiry.write(65_535, range(2, 5));
	buffers.empty();
	assert.equal(expiry.files, 0);
	expiry.write(1, range(3, 3));
	forever.write(1, range(2, 5));
	buffers.empty();
	// The buffers of all tables are written together.
	assert.deepEqual([expiry.files, forever.files], [1, 1]);
	now = 111_000;
	expiry.flush();
	assert.deepEqual([expiry.files, expiry.limit], [1, -1]);
	expiry.flush(range(1, 2));
	forever.flush(range(1, 2));
	assert.deepEqual([expiry.files, forever.files, forever.limit], [0, 0, -1]);
	assert.deepEqual(
		[100, 101, 102].map((written) => expiry.isOver(written)),
		[true, true, false],
	);
	// Files whose keys do not overlap with those of others are not read again.
	now = 200_000;
	for (const key of [7, 8, 9]) expiry.flush(range(key, key));
	assert.deepEqual([expiry.files, expiry.limit], [1, 101]);
	const saved = new ByteWriter();
	expiry.save(saved);
	const next = new Expiry(buffers, 10, () => now);
	next.load(new ByteReader(saved.view()));
	next.flush(range(6, 6));
	assert.deepEqual([next.files, next.limit], [1, -1]);
	next.flush(range(9, 9));
	assert.deepEqual([next.files, next.limit], [1, -1]);
	next.flush(range(5, 9));
	assert.deepEqual([next.files, next.limit], [0, 190]);
});

test("the numbers that were not used for the longest time come first", () => {
	const recency = new Recency();
	recency.reserve(6);
	for (const number of [3, 1, 4, 1, 5, 3]) recency.touch(number);
	assert.deepEqual([...recency.inOrder()], [4, 1, 5, 3]);
	recency.remove(5);
	recency.remove(5);
	assert.equal(recency.size, 3);
	assert.deepEqual([...recency.takeOldest(2)], [4, 1]);
	assert.equal(recency.has(1), false);
	recency.touch(1);
	assert.deepEqual([...recency.inOrder()], [3, 1]);
});

test("the index finds all places of a hash, also after others are gone", () => {
	const index = new ColdIndex();
	const hashOf = (address: number): number => Math.imul(address % 50, 0x9e3779b1) >>> 0;
	const findAll = (hash: number): number[] => {
		const found: number[] = [];
		index.find(hash, (address) => found.push(address));
		return found.sort((a, b) => a - b);
	};
	for (let address = 0; address < 1000; address++) index.add(hashOf(address), address);
	for (let address = 0; address < 1000; address += 3) assert.equal(index.remove(hashOf(address), address), true);
	assert.equal(index.remove(hashOf(0), 0), false);
	assert.deepEqual(
		findAll(hashOf(7)),
		Array.from({ length: 20 }, (_, i) => 7 + 50 * i).filter((address) => address % 3 !== 0),
	);
	index.move(hashOf(7), 7, 2 ** 40);
	assert.ok(index.has(hashOf(7), 2 ** 40) && !index.has(hashOf(7), 7));
	index.keepOnly((address) => address < 100);
	assert.equal(index.size, 65);
});

test("sessions that wait keep their numbers wherever they are", () => {
	const list = new WaitingList();
	const numbers = Array.from({ length: 40 }, (_, i) => list.add(i, i * 10));
	list.remove(numbers[1]!);
	list.move(numbers[2]!, -8);
	assert.deepEqual(
		list.takeOld(50, (place) => place === 0),
		{ places: [-8, 3, 4], since: [20, 30, 40] },
	);
	assert.equal(list.since(numbers[39]!), 390);
	const latest = new WaitingList();
	for (const [place, since] of [
		[3, 1],
		[1, 1],
		[2, 1],
		[0, 2],
	] as const)
		latest.add(place, since);
	const sort = (places: number[]): number[] => places.sort((a, b) => a - b);
	latest.dropFirst((place) => place !== 2, sort);
	assert.deepEqual(
		latest.takeOld(3, () => false),
		{ places: [3, 2, 0], since: [1, 1, 2] },
	);
	const next = new WaitingList();
	next.first = list.first;
	next.restore(numbers[7]!, 1, 70);
	next.restore(numbers[5]!, 0, 50);
	assert.deepEqual(
		next.takeOld(1000, () => false),
		{ places: [0, 1], since: [50, 70] },
	);
});

test("states that are not in memory go to files without a name", (context) => {
	const files = new MemoryFiles();
	const open = context.mock.method(files, "open");
	const owner = new ChunkSource([], []);
	owner.pace = { due: () => false, rest: async () => {}, stateFiles: files };
	const states = new StateFiles(owner);
	const store = new ColdStore({ mostHot: 1, lifetime: 0, options: "", now: () => 5000, makeTape: states.open });
	const { type } = headerOf({ k: "string" })[0]!;
	const keysFrom = (first: number, count: number) => [type.columnOf(Array.from({ length: count }, (_, i) => `key ${first + i}`))];
	for (let first = 0; first < 50_000; first += 10_000) {
		store.put(
			keysFrom(first, 10_000),
			10_000,
			() => 0,
			(row, output) => output.u32(first + row),
		);
	}
	assert.ok(open.mock.callCount() > 0);
	assert.deepEqual(files.list(""), []);
	const found = store.find(keysFrom(49_990, 20), 20, true);
	assert.deepEqual(
		found.wanted.map((wanted, i) => found.contents(i).u32() - wanted),
		new Array(10).fill(49_990),
	);
	assert.equal(store.size, 49_990);
	store.close();
	states.close();
});
