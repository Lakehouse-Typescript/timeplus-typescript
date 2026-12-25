/** Asks a running Proton how wide it takes each character to be, and writes that as `src/common/char-widths.ts`. */
import { writeFileSync } from "node:fs";
import { reference } from "../conformance/reference.ts";

const widths = new Uint8Array(0x110000).fill(0);
const batch = 50_000;
for (let start = 0x80; start < widths.length; start += batch) {
	const codes: number[] = [];
	for (let code = start; code < Math.min(start + batch, widths.length); code++) if (code < 0xd800 || code > 0xdfff) codes.push(code);
	if (codes.length === 0) continue;
	// The first row sets the width of the column; the padding of the others tells their width.
	const text = codes.map((code) => `x${String.fromCodePoint(code)}x`).join("\x01");
	const answer = await reference(`SELECT array_join(split_by_char('\x01', 'abcdef\x01${text}')) AS x`, "PrettyCompactNoEscapes", {
		output_format_pretty_max_rows: "1000000",
		output_format_parallel_formatting: "0",
		max_query_size: "10000000",
	});
	const padding = new Map<number, number>();
	for (const [, char, spaces] of answer.text.matchAll(/│ x(.)x( *) │/gsu)) padding.set(char!.codePointAt(0)!, spaces!.length);
	for (const code of codes) {
		const spaces = padding.get(code);
		if (spaces === undefined) throw new Error(`No width of ${code.toString(16)}`);
		widths[code] = 6 - 2 - spaces;
	}
}

function ranges(width: number): string {
	const found: string[] = [];
	for (let code = 0x80, last = 0; code < widths.length; code++) {
		if (widths[code] !== width || (code >= 0xd800 && code <= 0xdfff)) continue;
		const start = code;
		while (code + 1 < widths.length && widths[code + 1] === width) code++;
		found.push(`${(start - last).toString(36)}${code > start ? `-${(code - start).toString(36)}` : ""}`);
		last = code;
	}
	return found.join(" ");
}

writeFileSync(
	new URL("../src/common/char-widths.ts", import.meta.url),
	`/**
 * Characters that take no or two cells of a terminal; made by scripts/generate-char-widths.ts.
 * Each range is the distance from the end of the one before and, if there is more than one character, how many follow, in base 36.
 */
export const zeroWidthRanges =
	"${ranges(0)}";
export const doubleWidthRanges =
	"${ranges(2)}";
`,
);
