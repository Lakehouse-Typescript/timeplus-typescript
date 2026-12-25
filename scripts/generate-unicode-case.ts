/**
 * Writes src/common/unicode-case-data.ts: which characters Proton takes for the small and the capital form of one another.
 * Needs a running Proton: `node --experimental-strip-types scripts/generate-unicode-case.ts`.
 */
import { writeFileSync } from "node:fs";
import { reference } from "../conformance/reference.ts";

const LAST = 0x1f000;
const settings = { max_query_size: "100000000" };
const codesOf = (text: string): number[] => Array.from(text, (char) => char.codePointAt(0)!);
const hexOf = (code: number): string => Buffer.from(String.fromCodePoint(code)).toString("hex");
const byteLength = (code: number): number => (code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4);

const lower = new Map<number, number>();
const upper = new Map<number, number>();

/** Pairs of one length in bytes are what `lower_utf8` and `upper_utf8` change. */
async function readSameLength(): Promise<void> {
	for (let from = 0x80; from < LAST; from += 4096) {
		const codes = Array.from({ length: 4096 }, (_, i) => from + i).filter((code) => code < LAST && (code < 0xd800 || code > 0xdfff));
		const text = codes.map(hexOf).join("0a");
		const { text: answer, code: error } = await reference(
			`SELECT lower_utf8(x), upper_utf8(x) FROM (SELECT array_join(split_by_char('\\n', unhex('${text}'))) AS x)`,
			"TabSeparatedRaw",
			settings,
		);
		if (error) throw new Error(answer);
		const lines = answer.split("\n");
		for (const [i, code] of codes.entries()) {
			const [small, capital] = codesOf(lines[i]!.replace("\t", "")) as [number, number];
			if (small !== code) lower.set(code, small);
			if (capital !== code) upper.set(code, capital);
		}
	}
}

/** The others, and those that `lower_utf8` leaves alone, show in searches without regard to case. */
async function readOthers(): Promise<void> {
	for (let code = 0x80; code < LAST; code++) {
		if (code >= 0xd800 && code <= 0xdfff) continue;
		const small = codesOf(String.fromCodePoint(code).toLowerCase());
		if (small.length > 1 || small[0] === code) continue;
		if (byteLength(small[0]!) === byteLength(code) && !(code >= 0x2000 && code < 0x3000)) continue;
		const { text } = await reference(
			`SELECT position_case_insensitive_utf8(unhex('${hexOf(code)}'), unhex('${hexOf(small[0]!)}'))`,
			"TabSeparatedRaw",
		);
		if (text.trim() !== "1") continue;
		lower.set(code, small[0]!);
		if (small[0]! >= 0x80 && !upper.has(small[0]!)) upper.set(small[0]!, code);
	}
}

/** Runs of characters that lie one or two apart and change by the same number. */
function encode(map: Map<number, number>): string {
	const codes = [...map.keys()].sort((a, b) => a - b);
	const used = new Set<number>();
	const runs: string[] = [];
	let before = 0;
	for (const code of codes) {
		if (used.has(code)) continue;
		const delta = map.get(code)! - code;
		const run = (step: number): number => {
			let count = 1;
			while (
				map.has(code + count * step) &&
				!used.has(code + count * step) &&
				map.get(code + count * step)! - code - count * step === delta
			)
				count++;
			return count;
		};
		const step = run(1) >= run(2) ? 1 : 2;
		const count = run(step);
		for (let i = 0; i < count; i++) used.add(code + i * step);
		runs.push([code - before, delta, count * 2 + step - 1].map((number) => number.toString(36)).join(","));
		before = code;
	}
	return runs.join(" ");
}

await readSameLength();
await readOthers();
writeFileSync(
	new URL("../src/common/unicode-case-data.ts", import.meta.url),
	`/**
 * Letters and their other case; made by scripts/generate-unicode-case.ts.
 * Each run is the distance from the start of the one before, what is added to get the other letter, and twice the number of letters,
 * plus one if only every second character belongs to the run; all in base 36.
 */
export const lowerRuns =
	"${encode(lower)}";
export const upperRuns =
	"${encode(upper)}";
`,
);
console.log(lower.size, upper.size);
