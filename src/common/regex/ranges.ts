/** Sets of characters: first and last of each run, sorted, with a gap between runs. */
export type Ranges = readonly number[];

export const LAST_CHARACTER = 0x10ffff;

/** Sorts runs and joins those that touch. */
export function normalizeRanges(ranges: Ranges): number[] {
	const pairs: [from: number, to: number][] = [];
	for (let i = 0; i < ranges.length; i += 2) pairs.push([ranges[i]!, ranges[i + 1]!]);
	pairs.sort((a, b) => a[0] - b[0]);
	const result: number[] = [];
	for (const [from, to] of pairs) {
		const last = result.length - 1;
		if (last > 0 && from <= result[last]! + 1) result[last] = Math.max(result[last]!, to);
		else result.push(from, to);
	}
	return result;
}

/** All characters that are not in a set. */
export function negateRanges(ranges: Ranges): number[] {
	const result: number[] = [];
	let next = 0;
	for (let i = 0; i < ranges.length; i += 2) {
		if (next < ranges[i]!) result.push(next, ranges[i]! - 1);
		next = ranges[i + 1]! + 1;
	}
	if (next <= LAST_CHARACTER) result.push(next, LAST_CHARACTER);
	return result;
}

export function inRanges(ranges: Ranges, code: number): boolean {
	let low = 0;
	let high = ranges.length >> 1;
	while (low < high) {
		const middle = (low + high) >> 1;
		if (code > ranges[2 * middle + 1]!) low = middle + 1;
		else high = middle;
	}
	return 2 * low < ranges.length && code >= ranges[2 * low]!;
}
