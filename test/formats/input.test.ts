import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { cleaned, readLocally } from "../../conformance/read-locally.ts";
import { stringToBytes } from "../../src/common/bstr.ts";

type Line = [format: string, structure: string | null, settings: Record<string, string | number> | null, data: string, answer: string];

// Made by `node conformance/formats-input.ts --save=test/formats/input.jsonl` with the answers of a real Proton.
const lines = readFileSync(new URL("input.jsonl", import.meta.url), "utf8")
	.trimEnd()
	.split("\n")
	.map((line) => JSON.parse(line) as Line);

const byFormat = Map.groupBy(lines, ([format]) => format);
for (const [format, cases] of byFormat) {
	test(`${format} is read as in Proton`, async () => {
		for (const [, structure, settings, data, wanted] of cases) {
			const one = { format, structure: structure ?? undefined, ...(settings && { settings }) };
			for (const size of [0, 7]) {
				const answer = cleaned(await readLocally(one, stringToBytes(data), "?", size));
				const isError = wanted.startsWith("Code: ");
				const place = `${format} | ${structure} | ${JSON.stringify(settings)} | ${JSON.stringify(data)} | pieces of ${size}`;
				// Errors tell other things of the row if it comes in pieces.
				if (isError && size > 0) assert.match(answer, /^Code: /, place);
				else assert.equal(isError ? answer.split("\n")[0] : answer, wanted, place);
			}
		}
	});
}
