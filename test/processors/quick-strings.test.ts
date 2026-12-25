import assert from "node:assert/strict";
import { test } from "node:test";
import { type Column, ColumnNullable, ColumnString } from "../../src/columns/index.ts";
import { distinctTable } from "../../src/processors/hash-table/choose.ts";

let seed = 3;
function random(below: number): number {
	seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
	return Math.floor((seed / 2 ** 32) * below);
}

const makers: Readonly<Record<string, () => string>> = {
	"short strings": () => String.fromCharCode(...Array.from({ length: random(4) }, () => random(256))),
	"strings with the same beginning": () => `https://example.com/path/${random(20_000)}`,
	"strings of zeros": () => "\0".repeat(random(3000)),
	"strings that differ in one byte": () => {
		const bytes = Array.from({ length: 3 + random(40) }, () => 97);
		bytes[random(bytes.length)] = random(256);
		return String.fromCharCode(...bytes);
	},
	"long strings": () => `${random(500)}${"abc\xff".repeat(random(200))}${random(3)}`,
};

for (const [name, make] of Object.entries(makers)) {
	test(`${name} get numbers in the order in which they come`, () => {
		const first: Column = ColumnString.of([""]);
		const tables = [distinctTable([first]), distinctTable([first, new ColumnNullable(first, new Uint8Array(1))])];
		const known = new Map<string, number>();
		for (const rows of [1, 300, 9000, 77]) {
			const values = Array.from({ length: rows }, make);
			const skip = rows === 300 ? Uint8Array.from(values, () => random(2)) : undefined;
			const fresh: number[] = [];
			const groups = values.map((value, row) => {
				if (skip?.[row]) return 0xffffffff;
				if (!known.has(value)) {
					known.set(value, known.size);
					fresh.push(row);
				}
				return known.get(value);
			});
			const wanted = Array.from({ length: 2000 }, make);
			for (const [i, table] of tables.entries()) {
				const keysOf = (texts: readonly string[]): Column[] => {
					const column = ColumnString.of(texts);
					return i === 0 ? [column] : [column, new ColumnNullable(column, new Uint8Array(texts.length).fill(1))];
				};
				const result = new Uint32Array(rows);
				table.insert(keysOf(values), rows, result, skip);
				assert.deepEqual([...result], groups);
				assert.deepEqual([...table.fresh.subarray(0, table.added)], fresh);
				assert.equal(table.size, known.size);
				const found = new Uint32Array(2000);
				table.find(keysOf(wanted), 2000, found);
				assert.deepEqual(
					[...found],
					wanted.map((value) => known.get(value) ?? 0xffffffff),
				);
			}
		}
	});
}
