import assert from "node:assert/strict";
import { test } from "node:test";
import { MemoryFiles } from "../../src/storage/files.ts";
import type { SequenceRange } from "../../src/storage/mergetree/sequence-info.ts";
import { CommittedSequence, missingRanges, newestKeys, SeenKeys } from "../../src/storage/stream/sequences.ts";

const range = (start: number, end: number, index = 0, parts = 1): SequenceRange => ({ start, end, index, parts });

test("nothing is missing if the ranges follow each other", () => {
	assert.deepEqual(missingRanges([], 3), { ranges: [], committed: 3, last: 3 });
	assert.deepEqual(missingRanges([range(4, 6), range(1, 3)], 0), { ranges: [], committed: 6, last: 6 });
	assert.deepEqual(missingRanges([range(1, 3, 1, 2), range(1, 3, 0, 2)], 0), { ranges: [], committed: 3, last: 3 });
});

test("gaps before and between ranges are found", () => {
	assert.deepEqual(missingRanges([range(3, 4), range(8, 9)], 0), {
		ranges: [
			{ start: 1, end: 2 },
			{ start: 5, end: 7 },
		],
		committed: 0,
		last: 9,
	});
});

test("records that are known to be committed are not missing, although parts name some ranges before them", () => {
	assert.deepEqual(missingRanges([range(1, 15), range(19, 19), range(20, 25)], 18), { ranges: [], committed: 25, last: 25 });
	assert.deepEqual(missingRanges([range(1, 15, 0, 2)], 18), { ranges: [], committed: 18, last: 18 });
});

test("parts that were not written are named", () => {
	assert.deepEqual(missingRanges([range(1, 2), range(3, 5, 1, 4), range(3, 5, 3, 4), range(6, 6)], 0), {
		ranges: [{ start: 3, end: 5, parts: { count: 4, missing: [0, 2] } }],
		committed: 2,
		last: 6,
	});
});

test("ranges that do not fit together count as missing", () => {
	assert.deepEqual(missingRanges([range(1, 3, 0, 2), range(1, 4, 1, 2)], 0).ranges, [{ start: 1, end: 3 }]);
	// The same part twice does not make up for the other.
	assert.deepEqual(missingRanges([range(1, 3, 0, 2), range(1, 3, 0, 2)], 0).ranges, [
		{ start: 1, end: 3, parts: { count: 2, missing: [1] } },
	]);
});

test("the oldest keys are forgotten first", () => {
	const keys = new SeenKeys(2);
	assert.equal(keys.add("a", 1), true);
	assert.equal(keys.add("b", 2), true);
	assert.equal(keys.add("a", 3), false);
	assert.equal(keys.add("c", 4), true);
	assert.equal(keys.add("a", 5), true);
	assert.equal(keys.upTo(4).add("a", 6), true);
	assert.deepEqual(
		newestKeys(
			[
				{ time: 3, name: "c" },
				{ time: 1, name: "a" },
				{ time: 3, name: "c" },
				{ time: 2, name: "b" },
			],
			2,
		),
		[
			{ time: 2, name: "b" },
			{ time: 3, name: "c" },
		],
	);
});

test("the committed number is kept in a file", () => {
	const files = new MemoryFiles();
	files.makeFolder("shard");
	const committed = new CommittedSequence(files, "shard");
	assert.equal(committed.saved, -1);
	committed.save(12);
	assert.equal(new TextDecoder().decode(files.read("shard/committed_sn.txt")), "1\n12");
	assert.equal(new CommittedSequence(files, "shard").saved, 12);
});
