/**
 * Asks a real Proton for the answers to the expressions of the unit tests of the core functions, and writes them to
 * `test/functions-core/<subject>.tsv`: the expression, the type of its result or the code of the error, and a value for each row.
 * Run it after changing the list: `node conformance/functions-core-answers.ts`.
 */
import { writeFileSync } from "node:fs";
import { expressions } from "./functions-core-expressions.ts";
import { reference } from "./reference.ts";

for (const [subject, list] of Object.entries(expressions)) {
	const lines: string[] = [];
	for (const expression of list) {
		const { text, code } = await reference(`SELECT ${expression} FROM numbers(4)`, "TabSeparatedWithNamesAndTypes", { max_threads: "1" });
		if (code !== 0) {
			const message = /^Code: \d+\. DB::\w*Exception: (.*)\. \([A-Z_0-9]+\) \(version [^)]*\)\s*$/s.exec(text)?.[1] ?? text;
			lines.push([expression, code, message.replace(/: [Ww]hile .*$/s, "").replaceAll("\n", "\\n")].join("\t"));
			continue;
		}
		const [, type, ...rows] = text.trimEnd().split("\n");
		lines.push([expression, type, ...(new Set(rows).size === 1 ? [rows[0]] : rows)].join("\t"));
	}
	writeFileSync(new URL(`../test/functions-core/${subject}.tsv`, import.meta.url), `${lines.join("\n")}\n`);
	console.log(subject, lines.length);
}
