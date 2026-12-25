/**
 * Breaks queries of the tests, the smoke tests and the documentation at random places, and compares what the parser of a real
 * server says about them: the tree of `EXPLAIN AST` or the text of the error.
 *
 *     PROTON_URL=http://localhost:8123 node conformance/parser-mutations.ts [--count=10000] [--seed=1] [--show=20] [tests] [smoke] [docs]
 */

import { DbError } from "../src/common/errors.ts";
import { applyWithGlobal, normalizeUnions, separateIntersectExcept } from "../src/interpreter/rewrite/index.ts";
import { dumpTree, parseStatement, statementTree } from "../src/parser/index.ts";
import { corpus } from "./parser-corpus.ts";
import { Mutator } from "./parser-mutator.ts";
import { reference } from "./reference.ts";

const options = process.argv.slice(2).filter((argument) => argument.startsWith("--"));
const parts = process.argv.slice(2).filter((argument) => !argument.startsWith("--"));
const option = (name: string, otherwise: number): number =>
	Number(options.find((text) => text.startsWith(`--${name}=`))?.split("=")[1] ?? otherwise);
const count = option("count", 10_000);
const shown = option("show", 20);

const mutator = new Mutator(option("seed", 1), corpus(parts.length > 0 ? parts : undefined));

function answerHere(query: string): string {
	try {
		const statement = parseStatement(`EXPLAIN AST ${query}`, { clickhouseCompatible: true });
		if (statement.kind !== "explain" || !statement.query) return "no EXPLAIN";
		applyWithGlobal(statement.query);
		separateIntersectExcept(statement.query);
		normalizeUnions(statement.query, "ALL");
		return dumpTree(statementTree(statement.query));
	} catch (error) {
		if (!(error instanceof DbError)) return `FAILED ${(error as Error).stack}`;
		const { code, message, codeName } = error;
		return `Code: ${code}. DB::Exception: ${message}${message.endsWith(".") ? "" : "."} (${codeName})`;
	}
}

let done = 0;
let wrong = 0;
let refused = 0;
let different = 0;
async function work(): Promise<void> {
	while (done < count) {
		done++;
		const { source, text: query } = mutator.next();
		const { bytes, code } = await reference(Buffer.from(`EXPLAIN AST ${query}`, "latin1") as never, "TSVRaw");
		const expected = Buffer.from(bytes)
			.toString("latin1")
			.replace(/ \(version [\d.]+\)\n?$/, "");
		const actual = answerHere(query);
		if (code !== 0) wrong++;
		if (actual === expected) continue;
		if (code !== 0 && code !== 62 && !/^Code|^FAILED/.test(actual)) refused++;
		else if (++different <= shown) {
			const [expectedLines, actualLines] = [expected.split("\n"), actual.split("\n")];
			const line = expectedLines.findIndex((other, i) => other !== actualLines[i]);
			const part = (lines: string[]) => lines.slice(Math.max(0, line - 2), line + 4).join("\n");
			console.log(`--- ${source}\n${query}\n>>> expected\n${part(expectedLines)}\n>>> actual\n${part(actualLines)}\n`);
		}
	}
}
await Promise.all([work(), work(), work()]);
console.log(`${done} queries, ${wrong} with errors, ${refused} refused for their meaning, ${different} different`);
