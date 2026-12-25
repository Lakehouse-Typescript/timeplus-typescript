/** Queries of the tests and of the documentation of Proton, to compare the parser with. */

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { Lexer, Token } from "../src/parser/lexer.ts";

const protonRoot = process.env.PROTON_SOURCE ?? "/home/user/timeplus-io/proton-3.0.33";
const docsRoot = process.env.TIMEPLUS_DOCS ?? "/home/user/timeplus-io/docs/docs";

export interface CorpusQuery {
	/** Where it is from. */
	source: string;
	/** Bytes of the query, without the semicolon. */
	text: string;
}

function* filesIn(directory: string): Generator<string> {
	if (!existsSync(directory)) return;
	for (const name of readdirSync(directory).sort()) {
		const path = join(directory, name);
		if (statSync(path).isDirectory()) yield* filesIn(path);
		else yield path;
	}
}

const read = (path: string): string => readFileSync(path, "latin1");

/** Splits a script at its semicolons; the data of `INSERT` end with the line. */
export function splitQueries(script: string): string[] {
	const queries: string[] = [];
	const lexer = new Lexer(script);
	let begin = 0;
	let words = 0;
	let isInsert = false;
	const finish = (end: number) => {
		const text = script.slice(begin, end).trim();
		if (words > 0 && text !== "") queries.push(text);
		words = 0;
		isInsert = false;
	};
	for (let type = lexer.next(); ; type = lexer.next()) {
		if (type >= Token.EndOfStream) {
			finish(script.length);
			return queries;
		}
		if (type === Token.Semicolon) {
			finish(lexer.begin);
			begin = lexer.end;
			continue;
		}
		if (type === Token.Whitespace || type === Token.Comment) continue;
		const word = type === Token.BareWord ? script.slice(lexer.begin, lexer.end).toLowerCase() : "";
		if (words === 0) {
			begin = lexer.begin;
			isInsert = word === "insert";
		}
		words++;
		if (isInsert && (word === "values" || word === "format")) {
			const newline = script.indexOf("\n", lexer.end);
			const end = newline < 0 ? script.length : newline;
			finish(end);
			begin = end;
			lexer.end = end;
		}
	}
}

function yamlQueries(text: string): string[] {
	const queries: string[] = [];
	const lines = text.split("\n");
	for (let i = 0; i < lines.length; i++) {
		const match = /^(\s*)(?:- )?(?:sql|query):\s*(.*)$/.exec(lines[i]!);
		if (!match) continue;
		const [, indent, first] = match as unknown as [string, string, string];
		if (/^[|>][-+]?\s*$/.test(first)) {
			const block: string[] = [];
			while (i + 1 < lines.length && (lines[i + 1]!.trim() === "" || /^\s*/.exec(lines[i + 1]!)![0].length > indent.length))
				block.push(lines[++i]!);
			queries.push(...splitQueries(block.join(first.startsWith(">") ? " " : "\n")));
		} else if (first.startsWith('"') && first.endsWith('"')) queries.push(...splitQueries(first.slice(1, -1).replaceAll('\\"', '"')));
		else if (first.startsWith("'") && first.endsWith("'")) queries.push(...splitQueries(first.slice(1, -1).replaceAll("''", "'")));
		else {
			const block = [first];
			while (i + 1 < lines.length && /^\s*/.exec(lines[i + 1]!)![0].length > indent.length + 2) block.push(lines[++i]!.trim());
			queries.push(...splitQueries(block.join(" ")));
		}
	}
	return queries;
}

/** All queries, each text once. */
export function corpus(parts: readonly string[] = ["tests", "smoke", "docs"]): CorpusQuery[] {
	const seen = new Set<string>();
	const found: CorpusQuery[] = [];
	const add = (source: string, queries: readonly string[]) => {
		for (const text of queries) {
			if (seen.has(text)) continue;
			seen.add(text);
			found.push({ source, text });
		}
	};
	if (parts.includes("tests")) {
		for (const path of filesIn(join(protonRoot, "tests/queries_ported/0_stateless")))
			if (path.endsWith(".sql")) add(path, splitQueries(read(path)));
	}
	if (parts.includes("smoke")) {
		for (const path of filesIn(join(protonRoot, "tests/cluster/smoke"))) if (/\.ya?ml$/.test(path)) add(path, yamlQueries(read(path)));
	}
	if (parts.includes("docs")) {
		for (const path of filesIn(docsRoot)) {
			if (!/\.mdx?$/.test(path)) continue;
			for (const [, block] of read(path).matchAll(/```sql[^\n]*\n([\s\S]*?)```/g)) add(path, splitQueries(block!));
		}
	}
	return found;
}
