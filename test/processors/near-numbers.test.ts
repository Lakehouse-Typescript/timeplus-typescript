import assert from "node:assert/strict";
import { test } from "node:test";
import { ColumnVector } from "../../src/columns/index.ts";
import { type KeyTable, numberTable } from "../../src/processors/hash-table/key-table.ts";
import { cellsFor, NumberMap } from "../../src/processors/hash-table/maps.ts";

let seed = 5;
function random(below: number): number {
	seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
	return Math.floor((seed / 2 ** 32) * below);
}

/** Blocks of numbers that stay in a range, move up or down, or go far away. */
const walks: Readonly<Record<string, (block: number) => () => number>> = {
	"in a small range": () => () => 700 + random(5000),
	"one behind the other": (block) => {
		let next = block * 3000;
		return () => next++;
	},
	"one before the other": (block) => {
		let next = 4_000_000_000 - block * 3000;
		return () => next--;
	},
	"to both sides": (block) => () => 1_000_000 + (block % 2 === 0 ? 1 : -1) * block * 4000 + random(2000),
	"around zero, as 32 bits": (block) => () => (block * 100 + random(300) - 1000) >>> 0,
	"far away in the end": (block) => () => (block < 5 ? random(9000) : random(2 ** 32)),
	"far away from each other": () => () => random(2 ** 32) * 1000,
};

test("the size of a map can be told from the number of its keys", () => {
	const map = new NumberMap();
	for (let key = 1; key < 300_000; key++) {
		map.add(key, 0, key);
		if (map.byteSize !== 12 * cellsFor(key)) assert.fail(`${key} keys: ${map.byteSize}`);
	}
});

const orderOf = (table: KeyTable): number[] => [...table.order()];

for (const [name, walk] of Object.entries(walks)) {
	test(`numbers ${name} get the same groups with and without a place for each number`, () => {
		for (const expected of [0, 20_000]) {
			const near = numberTable(8, false, true);
			const usual = numberTable(8);
			for (const table of [near, usual]) table.reserve(expected);
			for (let block = 0; block < 8; block++) {
				const rows = [1, 3000, 40, 2500][random(4)]!;
				const give = walk(block);
				const column = (count: number) =>
					new ColumnVector(
						"u64",
						BigUint64Array.from({ length: count }, () => BigInt(give())),
					);
				const keys = [column(rows)];
				const skip = random(3) === 0 ? Uint8Array.from({ length: rows }, () => random(2)) : undefined;
				const wanted = [column(4000)];
				const results = [near, usual].map((table) => {
					const groups = new Uint32Array(rows);
					const added = table.insert(keys, rows, groups, skip);
					const found = new Uint32Array(4000);
					table.find(wanted, 4000, found);
					return { added, groups, found, fresh: table.fresh.slice(0, added), size: table.size };
				});
				assert.deepEqual(results[0], results[1]);
				if (random(5) === 0) assert.deepEqual(orderOf(near), orderOf(usual));
			}
			assert.deepEqual(orderOf(near), orderOf(usual));
		}
	});
}
