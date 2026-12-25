import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { runLocally } from "../../conformance/local.ts";
import { bytesToString, decodeUtf8, encodeUtf8 } from "../../src/common/bstr.ts";
import { DbError } from "../../src/common/errors.ts";

/** The type and the rows of an expression, or the code and the text of its error. Equal rows count as one. */
async function answer(expression: string): Promise<string[]> {
	try {
		const output = await runLocally(encodeUtf8(`SELECT ${expression} FROM numbers(4)`), "TabSeparatedWithNamesAndTypes");
		const [, type, ...rows] = decodeUtf8(bytesToString(output)).trimEnd().split("\n");
		return [type!, ...(new Set(rows).size === 1 ? [rows[0]!] : rows)];
	} catch (error) {
		if (!(error instanceof DbError)) throw error;
		return [
			String(error.code),
			decodeUtf8(error.message)
				.replace(/: [Ww]hile .*$|\.$/s, "")
				.replaceAll("\n", "\\n"),
		];
	}
}

// The files are made by conformance/functions-core-answers.ts, with the answers of a real Proton.
for (const subject of ["arithmetic", "comparison", "logic", "conditions", "nulls", "conversions"]) {
	test(`${subject} as in Proton`, async () => {
		const lines = readFileSync(new URL(`${subject}.tsv`, import.meta.url), "utf8")
			.trimEnd()
			.split("\n");
		const [given, wanted]: string[][] = [[], []];
		for (const line of lines) {
			const [expression, ...expected] = line.split("\t");
			given!.push([expression, ...(await answer(expression!))].join("\t"));
			wanted!.push([expression, ...expected].join("\t"));
		}
		assert.deepEqual(given, wanted);
	});
}
