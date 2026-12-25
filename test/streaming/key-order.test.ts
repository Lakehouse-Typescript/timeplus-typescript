import assert from "node:assert/strict";
import { mock, test } from "node:test";
import type { Value } from "../../src/columns/index.ts";
import { orderOfKeys } from "../../src/streaming/key-order.ts";
import { parseType } from "../../src/types/index.ts";
import { TestStreams } from "./queries.ts";

const sorted = (types: readonly string[], rows: readonly (readonly Value[])[]): unknown[] => {
	const parsed = types.map((type) => parseType(type));
	const columns = parsed.map((type, i) => {
		const builder = type.builder(rows.length);
		for (const row of rows) builder.append(row[i]!);
		return builder.finish();
	});
	return Array.from(orderOfKeys(columns, parsed), (row) => rows[row]!.join(" "));
};

test("keys of a fixed size are sorted as one number without a sign", () => {
	assert.deepEqual(sorted(["int32"], [[-1], [5], [3], [-7], [0], [256]]), ["0", "3", "5", "256", "-7", "-1"]);
	const pairs = [
		[1, 5n],
		[5, 1n],
		[-1, 3n],
		[3, -1n],
		[2, 2n],
	];
	assert.deepEqual(sorted(["int8", "int64"], pairs), ["1 5", "2 2", "3 -1", "5 1", "-1 3"]);
	assert.deepEqual(sorted(["fixed_string(3)"], [["b\0\0"], ["ab\0"], ["a\0\0"], ["abc"]]), ["a\0\0", "b\0\0", "ab\0", "abc"]);
});

test("other keys are sorted by their bytes, with the length in front if there are several", () => {
	assert.deepEqual(sorted(["string"], [["b"], ["ab"], ["a"], ["abc"], ["B"], [""]]), ["", "B", "a", "ab", "abc", "b"]);
	assert.deepEqual(sorted(["low_cardinality(string)"], [["b"], ["ab"], ["a"], ["abcdef"]]), ["a", "b", "ab", "abcdef"]);
	assert.deepEqual(sorted(["nullable(int32)"], [[5], [-1], [null], [256], [3]]), ["256", "3", "5", "-1", ""]);
});

test("sessions that are too old at the same time are given in the order of their keys", async (context) => {
	let now = 1000;
	const clocks = [mock.method(performance, "now", () => now), mock.method(Date, "now", () => 1_600_000_000_000 + now)];
	context.after(() => {
		for (const clock of clocks) clock.mock.restore();
	});
	const streams = new TestStreams();
	await streams.create("s", { k: "int32", t: "datetime('UTC')" });
	const query = await streams.start(
		"select k, count() from s group by k emit after key expire identified by t with maxspan 1s and timeout 1s",
	);
	assert.deepEqual(await query.send([5, -1, 3].map((k) => [k, 1_577_836_800])), []);
	now += 500;
	assert.deepEqual(await query.send([1, 0].map((k) => [k, 1_577_836_800])), []);
	now += 1600;
	assert.deepEqual(await query.send([[7, 1_577_836_800]]), ["3 1, 5 1, -1 1, 0 1, 1 1"]);
});
