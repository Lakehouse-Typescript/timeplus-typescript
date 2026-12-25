import { lowerRuns, upperRuns } from "./unicode-case-data.ts";

/** For each character the one of the other case, or itself. */
function readRuns(runs: string): Uint32Array {
	const pairs: [code: number, other: number][] = [];
	let start = 0;
	for (const run of runs.split(" ")) {
		const [distance, delta, shape] = run.split(",").map((digits) => Number.parseInt(digits, 36)) as [number, number, number];
		start += distance;
		for (let i = 0; i < shape >> 1; i++) {
			const code = start + (i << (shape & 1));
			pairs.push([code, code + delta]);
		}
	}
	const table = Uint32Array.from({ length: Math.max(...pairs.map(([code]) => code)) + 1 }, (_, code) => code);
	for (const [code, other] of pairs) table[code] = other;
	return table;
}

let lower: Uint32Array | undefined;
let upper: Uint32Array | undefined;

/** The small letter for a capital one; everything else stays as it is. */
export function toLowerCode(code: number): number {
	if (code < 0x80) return code >= 65 && code <= 90 ? code + 32 : code;
	lower ??= readRuns(lowerRuns);
	return code < lower.length ? lower[code]! : code;
}

/** The capital letter for a small one; everything else stays as it is. */
export function toUpperCode(code: number): number {
	if (code < 0x80) return code >= 97 && code <= 122 ? code - 32 : code;
	upper ??= readRuns(upperRuns);
	return code < upper.length ? upper[code]! : code;
}
