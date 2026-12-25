/**
 * Runs queries here and on a real Proton, and shows where the answers differ: `node conformance/compare-queries.ts "<query>"…`.
 * Of errors only the codes count, or with `MESSAGES=1` the texts too.
 */
import { bytesToString, decodeUtf8, encodeUtf8 } from "../src/common/bstr.ts";
import { toDbError } from "../src/common/errors.ts";
import { runLocally } from "./local.ts";
import { reference } from "./reference.ts";

/** The text of an error without the notes about where it happened. */
const message = (text: string): string =>
	text
		.trim()
		.replace(/( \(version [^)]*\)|\.?: ([Ww]hile executing|[Ww]hile processing|While converting source)[\s\S]*(?=\. \([A-Z_0-9]+\)))/g, "");

const settings = Object.fromEntries(new URLSearchParams(process.env.SET ?? ""));
const format = process.env.FORMAT ?? "TabSeparatedWithNamesAndTypes";
let same = 0;
const queries = process.argv.slice(2);
for (const sql of queries) {
	const theirs = await reference(sql, format, settings);
	let ours: string;
	let code = 0;
	try {
		ours = decodeUtf8(bytesToString(await runLocally(encodeUtf8(sql), format, settings)));
	} catch (error) {
		const failure = toDbError(error);
		ours = `${decodeUtf8(failure.display())}\n`;
		code = failure.code;
		if (process.env.STACK) ours += `${(error as Error).stack}\n`;
	}
	const isSame =
		code === theirs.code && (code === 0 ? ours === theirs.text : !process.env.MESSAGES || message(ours) === message(theirs.text));
	if (isSame) same++;
	if (isSame && !process.env.ALL) continue;
	console.log(`== ${sql}\n-- here${isSame ? " (same)" : ""}\n${ours}-- Proton\n${theirs.text.trimEnd().slice(0, 2000)}`);
}
console.log(`${same} of ${queries.length} are the same`);
