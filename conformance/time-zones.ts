/**
 * Compares all time zones with a running Proton around every change of the offset, at random times and at the ends of the calendar:
 * node conformance/time-zones.ts [part of a name]
 */
import { civilFromDays, epochIndex, TimeZone, timeZoneNames } from "../src/common/calendar.ts";
import { reference } from "./reference.ts";

const part = process.argv[2] ?? "";
const two = (value: number) => String(value).padStart(2, "0");

function clockText(zone: TimeZone, time: number): string {
	if (!zone.seek(time)) return "";
	const clock = time + zone.offset;
	const day = Math.floor(clock / 86400);
	const rest = clock - day * 86400;
	const { year, month, day: dayOfMonth } = civilFromDays(day);
	return `${year}-${two(month)}-${two(dayOfMonth)} ${two(Math.floor(rest / 3600))}:${two(Math.floor(rest / 60) % 60)}:${two(rest % 60)}`;
}

/** What the table of days says, without the stretches. */
function clockTextOfTable(zone: TimeZone, time: number): string {
	const index = zone.dayAt(time);
	const clock = zone.clockOn(index, time);
	const { year, month, day } = civilFromDays(index - epochIndex);
	const hour = Math.min(23, Math.floor(clock / 3600));
	return `${year}-${two(month)}-${two(day)} ${two(hour)}:${two(Math.floor(clock / 60) % 60)}:${two(clock % 60)}`;
}

const names = await reference("SELECT time_zone FROM system.time_zones ORDER BY time_zone", "TSV");
const mine = timeZoneNames();
const theirs = names.text.trim().split("\n").sort();
if (mine.join() !== theirs.join()) console.log("The names differ");

let failures = 0;
const failed = new Set<string>();
let compared = 0;
for (const name of mine.filter((zone) => zone.includes(part))) {
	const zone = TimeZone.get(name);
	const times = new Set<number>();
	// Conversion of numbers to datetime64 stops at the ends of the calendar in UTC.
	const first = Math.max(zone.dayStart(0), Date.UTC(1900, 0, 1) / 1000);
	const end = Math.min(zone.dayStart(146096) + 86400, Date.UTC(2300, 0, 1) / 1000);
	const add = (time: number) => {
		for (const offset of [-900, -1, 0, 1, 900]) if (time + offset >= first && time + offset < end) times.add(time + offset);
	};
	for (let time = first; time < end && zone.seek(time); time = zone.until) if (time < 2 ** 32 || time % 7 === 0) add(time);
	for (let i = 0; i < 100; i++) times.add(Math.floor(first + Math.random() * (end - first)));
	for (const time of [0, 86400, 2 ** 31, 2 ** 32, end]) add(time);
	const list = [...times].sort((a, b) => a - b);
	const quoted = `'${name}'`;
	const sql = `SELECT t, to_string(to_datetime64(t, 0, ${quoted})), timezone_offset(to_datetime64(t, 0, ${quoted})),
		to_int64(to_datetime64(to_string(to_datetime64(t, 0, ${quoted})), 0, ${quoted})), to_int64(to_datetime64(to_string(to_datetime64(t, 0, 'UTC')), 0, ${quoted}))
		FROM (SELECT array_join([${list.join()}]::array(int64)) AS t)`;
	const { text, code } = await reference(sql, "TSV", { max_query_size: "10000000", max_ast_elements: "1000000" });
	if (code !== 0) throw new Error(`${name}: ${text}`);
	const lines = text.trim().split("\n");
	for (const [i, line] of lines.entries()) {
		const time = list[i]!;
		const clock = clockText(zone, time);
		const parse = (value: string) =>
			zone.makeTime(...(value.split(/[- :]/).map(Number) as [number, number, number, number, number, number]));
		const utc = new Date(time * 1000).toISOString().slice(0, 19).replace("T", " ");
		const expected = [time, clock, zone.offsetAt(time), parse(clock), parse(utc)].join("\t");
		compared++;
		if (line === expected && clock === clockTextOfTable(zone, time)) continue;
		failures++;
		if (failed.size < 8 && !failed.has(name)) {
			console.log(`${name}\n  proton ${line}\n  here   ${expected}\n  table  ${clockTextOfTable(zone, time)}`);
		}
		failed.add(name);
	}
}
console.log(`${compared} times compared, ${failures} differ`, ...failed);
