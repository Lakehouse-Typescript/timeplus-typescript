import assert from "node:assert/strict";
import { test } from "node:test";
import { ColumnString, ColumnVector } from "../../src/columns/index.ts";
import { TimeZone } from "../../src/common/time-zone.ts";
import { windowsOf } from "../../src/functions/dates/windows.ts";
import { stringTable } from "../../src/processors/hash-table/key-table.ts";
import { WindowRuns } from "../../src/streaming/window-runs.ts";
import { DateTime64Type, DateTimeType, type IntervalUnit } from "../../src/types/index.ts";

/** Numbers that look random and are the same in each run. */
function numbers(seed: number): (below: number) => number {
	let state = seed;
	return (below) => {
		state = (Math.imul(state, 1103515245) + 12345) >>> 0;
		return Math.floor((state / 2 ** 32) * below);
	};
}

const sizes: readonly (readonly [number, IntervalUnit])[] = [
	[1, "second"],
	[7, "second"],
	[5, "minute"],
	[1, "hour"],
	[4, "hour"],
	[5, "hour"],
	[1, "day"],
	[3, "day"],
	[1, "week"],
	[1, "month"],
];

test("windows of runs of rows are the same as those of each row", () => {
	const next = numbers(1);
	// Days with a change of the clock, and the first ones that there are.
	const days = [Date.UTC(2024, 2, 31), Date.UTC(2024, 9, 27), Date.UTC(2024, 10, 3), Date.UTC(2020, 5, 1), 0];
	for (const name of ["UTC", "Europe/Berlin", "America/New_York", "Asia/Kolkata", "Australia/Lord_Howe"]) {
		const zone = TimeZone.get(name);
		for (const [count, unit] of sizes) {
			for (const scale of [0, 3]) {
				const type = scale === 0 ? new DateTimeType(name) : new DateTime64Type(scale, name);
				const runs = new WindowRuns(unit, BigInt(count), zone, scale);
				for (const day of days) {
					for (const [step, jump] of [
						[60, 1],
						[900, 20_000],
						[7200, 1],
					] as const) {
						let time = day / 1000 + next(86_400);
						const seconds = Array.from({ length: 200 }, () => (time += next(step)) - next(jump)).map((value) => Math.max(value, 0));
						const times =
							scale === 0
								? new ColumnVector("u32", Uint32Array.from(seconds))
								: new ColumnVector(
										"i64",
										BigInt64Array.from(seconds, (value) => BigInt(value * 1000 + next(1000))),
									);
						const expected = windowsOf({ name: "", type, column: times }, unit, BigInt(count), zone);
						const { starts, ends } = runs.windows(type, times);
						const context = `${count} ${unit} in ${name}, scale ${scale}, ${new Date(day).toISOString()}`;
						assert.deepEqual((starts as ColumnVector).data, (expected.starts as ColumnVector).data, context);
						assert.deepEqual((ends as ColumnVector).data, (expected.ends as ColumnVector).data, context);
					}
				}
			}
		}
	}
});

test("strings that come again get their group, whatever they have in common", () => {
	const next = numbers(2);
	const makers = [
		(n: number) => `device_${n}`,
		(n: number) => "x".repeat(n % 70),
		(n: number) => `same start ${"-".repeat(n % 3)}${n} and the same end`,
		(n: number) => String.fromCharCode(n % 256),
		(n: number) => `${n}\0`,
	];
	for (const make of makers) {
		for (const different of [10, 1000, 20_000]) {
			const table = stringTable("string");
			const expected = new Map<string, number>();
			for (let chunk = 0; chunk < 6; chunk++) {
				const texts = Array.from({ length: 5000 }, () => make(next(different)));
				const groups = new Uint32Array(texts.length);
				const skip = Uint8Array.from(texts, () => (next(10) === 0 ? 1 : 0));
				table.insert([ColumnString.of(texts)], texts.length, groups, skip);
				for (const [row, text] of texts.entries()) {
					if (skip[row] !== 0) continue;
					if (!expected.has(text)) expected.set(text, expected.size);
					if (groups[row] !== expected.get(text)) assert.fail(`${JSON.stringify(text)} is in group ${groups[row]}`);
				}
				assert.equal(table.size, expected.size);
			}
		}
	}
});
