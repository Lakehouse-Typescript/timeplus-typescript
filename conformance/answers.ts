/** Answers of a real Proton to expressions, kept in files next to the unit tests. */
import { readFileSync, writeFileSync } from "node:fs";
import { bytesToString, decodeUtf8, encodeUtf8 } from "../src/common/bstr.ts";
import { DbError } from "../src/common/errors.ts";
import { runLocally } from "./local.ts";
import { reference } from "./reference.ts";

/** Lists of expressions over the four rows of `numbers(4)`, by subject. */
export type Expressions = Readonly<Record<string, readonly string[]>>;

const format = "TabSeparatedWithNamesAndTypes";
const queryOf = (expression: string) => `SELECT ${expression} FROM numbers(4)`;
const fileOf = (folder: string, subject: string) => new URL(`../test/${folder}/${subject}.tsv`, import.meta.url);

/** The type and the value of each row; equal rows count as one. */
function linesOf(output: string): string[] {
	const [, type, ...rows] = output.trimEnd().split("\n");
	return [type!, ...(new Set(rows).size === 1 ? [rows[0]!] : rows)];
}

/** The code and the text, without the place where it happened. */
const errorOf = (code: number, message: string): string[] => [
	String(code),
	message
		.replace(/: [Ww]hile .*$/s, "")
		.replace(/\.$/, "")
		.replaceAll("\n", "\\n"),
];

/** Asks Proton and writes `test/<folder>/<subject>.tsv`: the expression, and either type and values or code and text of the error. */
export async function writeAnswers(folder: string, expressions: Expressions): Promise<void> {
	for (const [subject, list] of Object.entries(expressions)) {
		const lines: string[] = [];
		for (const expression of list) {
			const { text, code } = await reference(queryOf(expression), format, { max_threads: "1" });
			const message = /^Code: \d+\. DB::\w*Exception: (.*) \([A-Z_0-9]+\) \(version [^)]*\)\s*$/s.exec(text)?.[1] ?? text;
			lines.push([expression, ...(code === 0 ? linesOf(text) : errorOf(code, message))].join("\t"));
		}
		writeFileSync(fileOf(folder, subject), `${lines.join("\n")}\n`);
		console.log(subject, lines.length);
	}
}

async function answer(expression: string): Promise<string[]> {
	try {
		return linesOf(decodeUtf8(bytesToString(await runLocally(encodeUtf8(queryOf(expression)), format))));
	} catch (error) {
		if (error instanceof DbError) return errorOf(error.code, decodeUtf8(error.message));
		throw error;
	}
}

/** The lines of a file as they are, and as this engine would write them. */
export async function readAnswers(folder: string, subject: string): Promise<{ wanted: string[]; given: string[] }> {
	const wanted = readFileSync(fileOf(folder, subject), "utf8").trimEnd().split("\n");
	const given: string[] = [];
	for (const line of wanted) {
		const [expression] = line.split("\t");
		given.push([expression, ...(await answer(expression!))].join("\t"));
	}
	return { wanted, given };
}
