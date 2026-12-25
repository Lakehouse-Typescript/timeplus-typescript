import assert from "node:assert/strict";
import { test } from "node:test";
import { civilFromDays, daysFromCivil, epochIndex, lastIndex, TimeZone } from "../../src/common/calendar.ts";

const index = (year: number, month: number, day: number) => daysFromCivil(year, month, day) + epochIndex;

test("the calendar starts with 1900 and ends with 2299", () => {
	assert.equal(index(1900, 1, 1), 0);
	assert.equal(index(2299, 12, 31), lastIndex);
	for (const day of [-epochIndex, -1, 0, 59, 11016, lastIndex - epochIndex]) {
		const { year, month, day: ofMonth } = civilFromDays(day);
		assert.equal(daysFromCivil(year, month, ofMonth), day);
	}
});

test("times that a change of the clock skips or repeats", () => {
	const berlin = TimeZone.get("Europe/Berlin");
	assert.equal(berlin.makeTime(2024, 3, 31, 2, 30, 0), 1711845000);
	assert.equal(berlin.makeTime(2024, 10, 27, 2, 30, 0), 1729989000);
	assert.equal(TimeZone.get("Australia/Lord_Howe").makeTime(2024, 10, 6, 2, 15, 0), 1728141300);
});

test("offsets around a change of the clock", () => {
	const berlin = TimeZone.get("Europe/Berlin");
	assert.equal(berlin.offsetAt(1711846799), 3600);
	assert.equal(berlin.offsetAt(1711846800), 7200);
	assert.equal(berlin.dayStart(index(2024, 4, 1)) - berlin.dayStart(index(2024, 3, 31)), 23 * 3600);
});

test("days around midnight and before 1970", () => {
	const newYork = TimeZone.get("America/New_York");
	assert.equal(newYork.dayAt(-1e9), index(1938, 4, 24));
	const start = newYork.dayStart(index(2024, 7, 4));
	assert.equal(newYork.dayAt(start - 1), index(2024, 7, 3));
	assert.equal(newYork.dayAt(start), index(2024, 7, 4));
});
