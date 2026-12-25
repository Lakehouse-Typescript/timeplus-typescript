/**
 * Writes `src/common/time-zone-data.ts` from compiled time zone files:
 *
 *     node scripts/generate-time-zones.ts [folder of zoneinfo files] [file with the names of the zones, one on each line]
 *
 * Proton 3.0.33 has tzdata 2025a built with the data of the file `backzone`. To get that folder, take the release 2025a of
 * https://github.com/eggert/tz and run
 *
 *     make DATAFORM=vanguard PACKRATDATA=backzone PACKRATLIST=zone.tab TOPDIR=/some/folder posix_only
 *
 * Without a file of names, the names come from `system.time_zones` of a running Proton.
 */
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const folder = process.argv[2] ?? "/usr/share/zoneinfo";
const nameList = process.argv[3]
	? readFileSync(process.argv[3], "utf8")
	: execFileSync("proton", ["client", "-q", "SELECT time_zone FROM system.time_zones"], { encoding: "utf8" });
const names = nameList.trim().split("\n").sort();

/** Transitions before this are folded into the first offset: 1899-12-30. */
const start = Date.UTC(1899, 11, 30) / 1000;

interface Zone {
	first: number;
	/** Seconds since the transition before (since {@link start} for the first), and by how much the offset changes. */
	steps: string[];
	rule: string;
}

/** Reads the part with 64-bit times of a TZif file. */
function readZone(path: string): Zone {
	const bytes = readFileSync(path);
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const counts = (at: number) => [0, 1, 2, 3, 4, 5].map((i) => view.getUint32(at + 20 + 4 * i));
	const [isUt, isStd, leaps, times, types, chars] = counts(0) as [number, number, number, number, number, number];
	const second = 44 + times * 5 + types * 6 + chars + leaps * 8 + isStd + isUt;
	const [isUt2, isStd2, leaps2, times2, types2, chars2] = counts(second) as [number, number, number, number, number, number];
	const timesAt = second + 44;
	const indexesAt = timesAt + 8 * times2;
	const typesAt = indexesAt + times2;
	const footerAt = typesAt + 6 * types2 + chars2 + leaps2 * 12 + isStd2 + isUt2;
	const offsetOf = (type: number) => view.getInt32(typesAt + 6 * type);

	let first = offsetOf(0);
	let offset = first;
	let last = start;
	const steps: string[] = [];
	for (let i = 0; i < times2; i++) {
		const time = Number(view.getBigInt64(timesAt + 8 * i));
		const next = offsetOf(bytes[indexesAt + i]!);
		if (time < start) first = next;
		else if (next !== offset || i === times2 - 1) {
			// The last one stays even if the offset does not change, because the rule holds from there on.
			steps.push(`${(time - last).toString(36)}${next < offset ? "-" : "+"}${Math.abs(next - offset).toString(36)}`);
			last = time;
		}
		offset = next;
	}
	const rule = readRule(bytes.toString("latin1", footerAt).trim());
	if (rule.length === 1 && rule[0] !== offset) throw new Error(`${path}: the last offset is not that of the footer`);
	return { first, steps, rule: rule.length === 1 ? "" : rule.join(" ") };
}

/** Seconds of `[+-]hh[:mm[:ss]]`. */
function seconds(text: string): number {
	const [hours, minutes = "0", rest = "0"] = text.replace(/^[+-]/, "").split(":");
	return (text.startsWith("-") ? -1 : 1) * (Number(hours) * 3600 + Number(minutes) * 60 + Number(rest));
}

/** The rule for the time after the last transition: one offset, or two offsets and when to change to the second and back. */
function readRule(footer: string): number[] {
	const match = /^(?:<[^>]+>|[A-Za-z]+)([-+\d:]+)(?:(?:<[^>]+>|[A-Za-z]+)([-+\d:]*),(M[^,]+),(M[^,]+))?$/.exec(footer);
	if (!match) throw new Error(`Cannot read the rule ${footer}`);
	const standard = 0 - seconds(match[1]!);
	if (!match[3]) return [standard];
	const changes = [match[3], match[4]!].flatMap((change) => {
		const [day, time = "2"] = change.slice(1).split("/");
		return [...day!.split(".").map(Number), seconds(time)];
	});
	return [standard, match[2] ? 0 - seconds(match[2]) : standard + 3600, ...changes];
}

const groups = new Map<string, { zone: Zone; names: string[] }>();
for (const name of names) {
	const zone = readZone(join(folder, name));
	const key = JSON.stringify(zone);
	const group = groups.get(key);
	if (group) group.names.push(name);
	else groups.set(key, { zone, names: [name] });
}

// The most common steps get codes of one character, the rest of two.
const counts = new Map<string, number>();
for (const { zone } of groups.values()) for (const step of zone.steps) counts.set(step, (counts.get(step) ?? 0) + 1);
const steps = [...counts].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).map(([step]) => step);
const alphabet = Array.from({ length: 94 }, (_, i) => String.fromCharCode(33 + i)).filter((char) => !'"\\'.includes(char));
const size = alphabet.length;
const long = Math.max(0, Math.ceil((steps.length - size) / (size - 1)));
const short = size - long;
const codes = new Map(
	steps.map((step, i) => {
		const rest = i - short;
		return [step, i < short ? alphabet[i]! : alphabet[short + Math.floor(rest / size)]! + alphabet[rest % size]!];
	}),
);

const rules = [...new Set([...groups.values()].map(({ zone }) => zone.rule))].sort();
const wrap = (words: string[]) => {
	const lines = [""];
	for (const word of words) {
		if (lines[lines.length - 1]!.length + word.length > 130) lines.push("");
		lines[lines.length - 1] += `${word} `;
	}
	return lines.map((line, i) => `\t${JSON.stringify(i === lines.length - 1 ? line.trimEnd() : line)}`).join(" +\n");
};

const text = `/** Time zones of tzdata 2025a, made by scripts/generate-time-zones.ts. See src/common/time-zone.ts for how to read them. */

/** Seconds since the transition before and change of the offset, both in base 36, the most common steps first. */
export const zoneSteps =
${wrap(steps)};

/** Offset, other offset, and month, week, day of the week and seconds of the day of the change to the other offset and back. */
export const zoneRules: readonly string[] = [
${rules.map((rule) => `\t${JSON.stringify(rule)},`).join("\n")}
];

/** Names, first offset, number of the rule for the time after the last step, codes of the steps. */
export const zoneData: readonly string[] = [
${[...groups.values()]
	.map(({ zone, names }) => {
		const fields = [names.join(","), zone.first, rules.indexOf(zone.rule), zone.steps.map((step) => codes.get(step)).join("")];
		return `\t${JSON.stringify(fields.join(" "))},`;
	})
	.join("\n")}
];
`;
writeFileSync(new URL("../src/common/time-zone-data.ts", import.meta.url), text);
console.log(`${names.length} zones, ${groups.size} different ones, ${steps.length} different steps, ${text.length} characters`);
