import assert from "node:assert/strict";
import { test } from "node:test";
import { TimeZone } from "../../src/common/calendar.ts";
import { checkHop, checkWindow, intervalScale, windowStarts, windowsOf } from "../../src/functions/dates/windows.ts";
import { type IntervalUnit, parseType } from "../../src/types/index.ts";

const utc = TimeZone.get("UTC");
const time = Date.UTC(2024, 4, 3, 11, 59, 59) / 1000;

function windowAt(typeName: string, value: number | bigint, unit: IntervalUnit, count: bigint): [unknown, unknown] {
	const type = parseType(typeName);
	const { starts, ends } = windowsOf({ type, name: "t", column: type.columnOf([value]) }, unit, count, utc);
	return [starts.get(0), ends.get(0)];
}

test("start and end of windows", () => {
	assert.deepEqual(windowAt("datetime", time, "month", 1n), [Date.UTC(2024, 4, 1) / 1000, Date.UTC(2024, 5, 1) / 1000]);
	assert.deepEqual(windowAt("datetime", time, "minute", 7n), [Date.UTC(2024, 4, 3, 11, 56) / 1000, Date.UTC(2024, 4, 3, 12, 3) / 1000]);
	const ticks = BigInt(time) * 1000n;
	assert.deepEqual(windowAt("datetime64(3)", ticks + 876n, "millisecond", 250n), [ticks + 750n, ticks + 1000n]);
});

test("sizes that windows cannot have", () => {
	const type = parseType("datetime");
	assert.throws(() => windowStarts({ type, name: "t", column: type.columnOf([time]) }, "second", 0n, utc), {
		message: "Invalid window interval '0', it must be a positive integer",
	});
	assert.throws(() => checkWindow("tumble", "millisecond", 7n, 3), {
		message: "Invalid window interval, one hour must have an integer number of windows in tumble function",
	});
	assert.throws(() => checkWindow("tumble", "millisecond", 5n, 0), {
		message: "Invalid window interval, the window scale '3' cannot exceed the event time scale '0' in tumble function",
	});
	assert.throws(() => checkHop({ unit: "second", count: 10n }, { unit: "second", count: 5n }, 0), {
		message: "Slide size shall be less than or equal to window size in hop function",
	});
});

test("pieces of hop windows, and digits that windows need", () => {
	assert.deepEqual(checkHop({ unit: "second", count: 10n }, { unit: "second", count: 25n }, 0), { unit: "second", count: 5n });
	assert.equal(intervalScale("millisecond", 5000n), 0);
	assert.equal(intervalScale("microsecond", 1200n), 4);
	assert.equal(intervalScale("hour", 1n), 0);
});
