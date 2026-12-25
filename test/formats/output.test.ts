import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { blocksFrom, masked, type Written, writeLocally } from "../../conformance/write-locally.ts";
import { parseType } from "../../src/types/index.ts";

interface Line {
	readonly sql: string;
	readonly settings: Record<string, string>;
	readonly types: [name: string, type: string][];
	readonly rowsBeforeLimit?: number;
	readonly native: string;
	readonly totals?: string;
	readonly extremes?: string;
	readonly answers: Record<string, string>;
}

const blocks = (base64: string | undefined): Written["blocks"] => (base64 ? blocksFrom(Buffer.from(base64, "base64")) : []);

// Made by `node conformance/formats-output.ts --save=test/formats/output.jsonl` with the answers of a real Proton.
const lines = readFileSync(new URL("output.jsonl", import.meta.url), "utf8")
	.trimEnd()
	.split("\n");
for (const line of lines) {
	const { sql, settings, types, rowsBeforeLimit, native, totals, extremes, answers } = JSON.parse(line) as Line;
	test(`written as in Proton: ${sql || types.map(([, type]) => type).join(", ")} ${JSON.stringify(settings)}`, () => {
		const written: Written = {
			blocks: blocks(native),
			header: types.map(([name, type]) => ({ name, type: parseType(type) })),
			totals: blocks(totals)[0],
			extremes: blocks(extremes)[0],
			rowsBeforeLimit,
		};
		for (const [format, answer] of Object.entries(answers)) {
			assert.equal(masked(writeLocally(format, written, settings, answer)), answer, format);
		}
	});
}
