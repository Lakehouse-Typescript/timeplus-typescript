/**
 * Compares `EXPLAIN AST` for queries of the tests, the smoke tests and the documentation.
 *
 *     PROTON_URL=http://localhost:8123 node conformance/parser-tree.ts [--show=20] [tests] [smoke] [docs]
 */

import { DbError } from "../src/common/errors.ts";
import { applyWithGlobal, normalizeUnions, separateIntersectExcept } from "../src/interpreter/rewrite/index.ts";
import { parseStatement } from "../src/parser/index.ts";
import { dumpTree, statementTree } from "../src/parser/tree.ts";
import { corpus } from "./parser-corpus.ts";
import { reference } from "./reference.ts";

const options = process.argv.slice(2).filter((argument) => argument.startsWith("--"));
const parts = process.argv.slice(2).filter((argument) => !argument.startsWith("--"));
const shown = Number(options.find((option) => option.startsWith("--show="))?.slice(7) ?? 20);

function dumpHere(query: string): string {
	try {
		const statement = parseStatement(`EXPLAIN AST ${query}`, { clickhouseCompatible: true });
		if (statement.kind !== "explain" || !statement.query) return "no EXPLAIN";
		applyWithGlobal(statement.query);
		separateIntersectExcept(statement.query);
		normalizeUnions(statement.query, "ALL");
		return dumpTree(statementTree(statement.query));
	} catch (error) {
		return error instanceof DbError ? `${error.code}` : `FAILED ${(error as Error).stack}`;
	}
}

const queries = corpus(parts.length > 0 ? parts : undefined);
const refused = new Map<string, number>();
let same = 0;
let different = 0;
let next = 0;
async function work(): Promise<void> {
	while (next < queries.length) {
		const { source, text } = queries[next++]!;
		const { bytes, code } = await reference(Buffer.from(`EXPLAIN AST ${text}`, "latin1") as never, "TSVRaw");
		const answer = Buffer.from(bytes).toString("latin1");
		const expected = code === 0 ? answer : String(code);
		const actual = dumpHere(text);
		if (actual === expected) same++;
		else if (code !== 0 && code !== 62 && !/^\d+$|^FAILED/.test(actual)) {
			// Refused for its meaning, which is not for the parser.
			const reason = answer.replace(/^Code: \d+\. DB::Exception: /, "").slice(0, 60);
			refused.set(reason, (refused.get(reason) ?? 0) + 1);
		} else if (++different <= shown) {
			const [expectedLines, actualLines] = [expected.split("\n"), actual.split("\n")];
			const at = expectedLines.findIndex((line, i) => line !== actualLines[i]);
			const part = (lines: string[]) => lines.slice(Math.max(0, at - 3), at + 4).join("\n");
			console.log(`--- ${source}\n${text.slice(0, 700)}\n>>> expected\n${part(expectedLines)}\n>>> actual\n${part(actualLines)}\n`);
			if (code) console.log(answer.slice(0, 400));
		}
	}
}
await Promise.all([work(), work(), work()]);
for (const [reason, count] of refused) console.log(`${count} refused: ${reason}`);
console.log(`${queries.length} queries, ${same} same, ${different} different`);
