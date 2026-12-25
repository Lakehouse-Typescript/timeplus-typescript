import { normalizeRanges, type Ranges } from "./ranges.ts";
import { foldedLetters, unicodeGroups } from "./unicode-data.ts";

const read = (digits: string) => Number.parseInt(digits, 36);
const groups = new Map<string, Ranges>();

/** The characters of a group like `L`, `Nd` or `Greek`, or undefined if there is no such group. */
export function unicodeGroup(name: string): Ranges | undefined {
	const known = groups.get(name);
	if (known) return known;
	if (!Object.hasOwn(unicodeGroups, name)) return undefined;
	const ranges: number[] = [];
	let at = 0;
	for (const run of unicodeGroups[name]!.split(" ")) {
		const [distance, more = "0"] = run.split(",");
		const from = at + read(distance!);
		at = from + read(more);
		ranges.push(from, at);
	}
	groups.set(name, ranges);
	return ranges;
}

/** Letters that are the same without regard to case, such as `k`, `K` and the sign for kelvin. */
let folded: Map<number, readonly number[]> | undefined;

function readFolded(): Map<number, readonly number[]> {
	const result = new Map<number, readonly number[]>();
	let at = 0;
	for (const run of foldedLetters.split(" ")) {
		const [distance, count, step, ...others] = run.split(",").map(read) as [number, number, number, ...number[]];
		at += distance;
		for (let i = 0; i < count; i++) {
			const first = at + i * step;
			const letters = [first, ...others.map((other) => first + other)];
			for (const letter of letters) result.set(letter, letters);
		}
	}
	return result;
}

/** All forms of a letter, or undefined if there is only one. */
export function lettersLike(code: number): readonly number[] | undefined {
	folded ??= readFolded();
	return folded.get(code);
}

/** Adds the other forms of all letters in a set. */
export function foldRanges(ranges: Ranges): number[] {
	folded ??= readFolded();
	const result = [...ranges];
	for (let i = 0; i < ranges.length; i += 2) {
		const from = ranges[i]!;
		const to = ranges[i + 1]!;
		if (to - from < folded.size) {
			for (let code = from; code <= to; code++) for (const other of folded.get(code) ?? []) result.push(other, other);
		} else {
			for (const [code, others] of folded) if (code >= from && code <= to) for (const other of others) result.push(other, other);
		}
	}
	return normalizeRanges(result);
}
