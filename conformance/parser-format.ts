/**
 * Compares the printing of queries, and the messages for broken ones, with `proton format`.
 *
 *     node conformance/parser-format.ts [--multiline] [--show=20] [--only=errors] [--mutations=1000] [tests] [smoke] [docs]
 *
 * With mutations it takes that many randomly broken queries, of which some are still right.
 */

import { spawnSync } from "node:child_process";
import { DbError } from "../src/common/errors.ts";
import { formatNode, parseStatement, type Statement } from "../src/parser/index.ts";
import { type CorpusQuery, corpus } from "./parser-corpus.ts";
import { Mutator } from "./parser-mutator.ts";

const options = process.argv.slice(2).filter((argument) => argument.startsWith("--"));
const parts = process.argv.slice(2).filter((argument) => !argument.startsWith("--"));
const multiline = options.includes("--multiline");
const shown = Number(options.find((option) => option.startsWith("--show="))?.slice(7) ?? 20);
const flags = multiline ? [] : ["--oneline"];

function runFormat(input: string, more: readonly string[] = []): string {
	const { stdout } = spawnSync("proton", ["format", ...flags, ...more], { input: Buffer.from(input, "latin1"), maxBuffer: 1 << 28 });
	return stdout.toString("latin1");
}

/** What `proton format` gives for one query: its text or the message of the error. */
export function formatWithProton(query: string): string {
	const { stdout, stderr } = spawnSync("proton", ["format", ...flags], { input: Buffer.from(query, "latin1"), maxBuffer: 1 << 28 });
	const output = `${stdout.toString("latin1")}${stderr.toString("latin1")}`;
	const error = /^Code: (\d+)\. DB::Exception: ([\s\S]*?), Stack trace \(when copying/.exec(output);
	return error ? `${error[1]}: ${error[2]}` : output.replace(/\n$/, "");
}

/** The same from this parser. */
export function formatHere(query: string): string {
	try {
		const statement = parseStatement(query, { description: "query" });
		if (statement.kind === "insert" && statement.dataStart !== undefined) {
			return "578: Can't format ASTInsertQuery with data, since data will be lost. (INVALID_FORMAT_INSERT_QUERY_WITH_DATA)";
		}
		return formatNode(statement as Statement, { multiline });
	} catch (error) {
		if (error instanceof DbError) return `${error.code}: ${error.message}${error.message.endsWith(".") ? "" : "."} (${error.codeName})`;
		return `FAILED ${(error as Error).stack}`;
	}
}

interface Difference {
	query: CorpusQuery;
	expected: string;
	actual: string;
}

if (import.meta.main ?? process.argv[1]?.endsWith("parser-format.ts")) {
	let queries = corpus(parts.length > 0 ? parts : undefined);
	const mutations = Number(options.find((option) => option.startsWith("--mutations="))?.slice(12) ?? 0);
	if (mutations > 0) {
		const mutator = new Mutator(1, queries);
		queries = Array.from({ length: mutations }, () => mutator.next());
	}
	const differences: Difference[] = [];
	const good: { query: CorpusQuery; actual: string }[] = [];
	const bad: typeof good = [];
	for (const query of queries) {
		const actual = formatHere(query.text);
		(/^(\d+: |FAILED)/.test(actual) ? bad : good).push({ query, actual });
	}
	/** Compares many at once, and in smaller parts if something is different. */
	const compare = (list: typeof good): void => {
		if (list.length === 0) return;
		if (list.length === 1) {
			const [{ query, actual }] = list as [(typeof good)[0]];
			const expected = formatWithProton(query.text);
			if (expected !== actual) differences.push({ query, expected, actual });
			return;
		}
		const output = runFormat(list.map(({ query }) => query.text).join("\n;\n"), ["--multiquery"]);
		if (output === list.map(({ actual }) => `${actual}\n;\n\n`).join("")) return;
		const middle = list.length >> 1;
		compare(list.slice(0, middle));
		compare(list.slice(middle));
	};
	if (!options.includes("--only=errors")) for (let i = 0; i < good.length; i += 64) compare(good.slice(i, i + 64));
	if (!options.includes("--only=good")) for (const item of bad) compare([item]);
	for (const { query, expected, actual } of differences.slice(0, shown)) {
		console.log(
			`--- ${query.source}\n${query.text.slice(0, 1500)}\n>>> expected\n${expected.slice(0, 1500)}\n>>> actual\n${actual.slice(0, 1500)}\n`,
		);
	}
	console.log(`${queries.length} queries, ${bad.length} with errors, ${differences.length} different`);
}
