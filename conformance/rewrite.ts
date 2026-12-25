import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { DbError } from "../src/common/errors.ts";
import { Settings } from "../src/common/settings.ts";
import { formatNode, parseStatement, type SelectUnion, type Statement } from "../src/parser/index.ts";
import { applySettings, QueryRewriter } from "./rewrite-driver.ts";
import { type Answer, rows, ServerContext, ServerError, ServerFunctions, SyncServer } from "./rewrite-server.ts";

/**
 * Compares rewritten queries with `EXPLAIN SYNTAX` of a real Proton, for all `SELECT`s of SQL tests:
 * `rewrite.ts <directory of the tests> <file with names of tests> <report> [part of a name]`.
 * Each test runs its other statements in a database of its own, `rewrite_test`, which is dropped afterwards.
 */

const [directory = "", list = "", report = "", only = ""] = process.argv.slice(2);
const database = "rewrite_test";
const base = { default_format: "TSVRaw" };

const server = new SyncServer();
const functions = new ServerFunctions(server);
const serverSettings = rows(server.run("SELECT name, value FROM system.settings WHERE changed FORMAT TSV")) as [string, string][];

/** Statements that reach outside of the database of the test. */
const reachesOut =
	/\b(CREATE|DROP|DETACH|ATTACH|RENAME)\s+DATABASE\b|\b(CREATE|DROP|ALTER)\s+(OR\s+REPLACE\s+)?(AGGREGATE\s+)?(FUNCTION|USER|ROLE|QUOTA|ROW\s+POLICY|SETTINGS\s+PROFILE|NAMED\s+COLLECTION|FORMAT\s+SCHEMA|DISK|STORAGE\s+POLICY|DICTIONARY|EXTERNAL|TASK|ALERT|INPUT)\b|^\s*(SYSTEM|KILL|GRANT|REVOKE|USE)\b|\bdefault\./im;

/** Parts of a script between semicolons that are not in strings or comments. */
export function splitScript(text: string): string[] {
	const parts: string[] = [];
	let start = 0;
	const token =
		/--[^\n]*|#!?[^\n]*|\/\*[\s\S]*?\*\/|'(?:[^'\\]|\\[\s\S]|'')*'|`(?:[^`\\]|\\[\s\S])*`|"(?:[^"\\]|\\[\s\S])*"|;|[^;'"`\-/#]+|[\s\S]/g;
	for (const match of text.matchAll(token)) {
		if (match[0] !== ";") continue;
		parts.push(text.slice(start, match.index));
		start = match.index + 1;
	}
	parts.push(text.slice(start));
	return parts.filter((part) => part.replace(/--[^\n]*|\/\*[\s\S]*?\*\//g, "").trim());
}

type Outcome = "same" | "same error" | "same code" | "other" | "only here" | "only there" | "other error" | "crash";

const totals = new Map<Outcome, number>();
let skipped = 0;

function note(outcome: Outcome, test: string, sql: string, ours: string, theirs: string): void {
	totals.set(outcome, (totals.get(outcome) ?? 0) + 1);
	if (outcome === "same" || outcome === "same error") return;
	appendFileSync(report, `=== ${outcome}: ${test}\n${sql.trim()}\n--- here\n${ours}\n--- there\n${theirs}\n`, "latin1");
}

const numberSubqueries = (text: string): string => {
	const numbers = new Map<string, number>();
	return text.replace(/_subquery(\d+)/g, (_, number: string) => {
		if (!numbers.has(number)) numbers.set(number, numbers.size + 1);
		return `_subquery${numbers.get(number)}`;
	});
};

function messageOf({ text }: Answer): string {
	const match = /^Code: \d+\. DB::Exception: ([\s\S]*?)\. \(([A-Z_0-9]+)\)[\s\S]*$/.exec(text);
	return match?.[1] ?? text;
}

function compare(test: string, query: SelectUnion, settings: Settings, options: Record<string, string>, sources: Map<string, never>): void {
	delete query.output;
	const text = formatNode(query);
	const answer = server.run(`EXPLAIN SYNTAX ${text}`, options);
	const context = new ServerContext(server, functions, settings, options);
	let ours: string;
	let code = 0;
	try {
		new QueryRewriter(context, database, sources).explain({ query });
		ours = numberSubqueries(formatNode(query, { multiline: true }));
	} catch (error) {
		if (error instanceof ServerError) {
			// What the rewriting asked was refused, so the query must be refused too.
			ours = messageOf(error.answer);
			code = error.answer.code;
		} else if (error instanceof DbError) {
			ours = error.message;
			code = error.code;
		} else {
			note("crash", test, text, (error as Error).stack ?? String(error), answer.text);
			return;
		}
	}
	const theirs = numberSubqueries(answer.code ? messageOf(answer) : answer.text.replace(/\n$/, ""));
	if (!code && !answer.code) note(ours === theirs ? "same" : "other", test, text, ours, theirs);
	else if (!answer.code) note("only here", test, text, `${code} ${ours}`, theirs);
	else if (!code) note("only there", test, text, ours, `${answer.code} ${theirs}`);
	else if (code !== answer.code) note("other error", test, text, `${code} ${ours}`, `${answer.code} ${theirs}`);
	else
		note(theirs.startsWith(numberSubqueries(ours)) ? "same error" : "same code", test, text, `${code} ${ours}`, `${answer.code} ${theirs}`);
}

function runTest(name: string): void {
	const script = readFileSync(`${directory}/${name}.sql`, "latin1");
	if (reachesOut.test(script)) {
		skipped++;
		return;
	}
	server.run(`DROP DATABASE IF EXISTS ${database} CASCADE`);
	server.run(`CREATE DATABASE ${database}`);
	const options = { ...base, database, session_id: `${database}_${name}_${process.pid}`, session_timeout: "60" };
	const settings = new Settings(serverSettings);
	const sources = new Map<string, never>();
	for (const sql of splitScript(script)) {
		let statement: Statement;
		try {
			statement = parseStatement(sql);
		} catch {
			server.run(sql, options);
			continue;
		}
		if (statement.kind === "union") compare(name, statement, settings, options, sources);
		else if (
			statement.kind === "explain" &&
			statement.type === "syntax" &&
			(statement.query as SelectUnion | undefined)?.kind === "union"
		) {
			compare(name, statement.query as SelectUnion, settings, options, sources);
		} else if (statement.kind !== "explain") {
			const { code } = server.run(sql, options);
			if (statement.kind === "set" && !code) {
				try {
					applySettings(settings, statement.changes);
				} catch {
					// A setting that is unknown here has no meaning for the rewriting.
				}
			}
			sources.clear();
		}
	}
	server.run(`DROP DATABASE IF EXISTS ${database} CASCADE`);
}

writeFileSync(report, "");
const names = readFileSync(list, "utf8")
	.split("\n")
	.filter(Boolean)
	.filter((name) => name.includes(only));
let done = 0;
for (const name of names) {
	try {
		runTest(name);
	} catch (error) {
		if ((error as { code?: string }).code !== "ENOENT") console.log(name, error);
	}
	if (++done % 100 === 0) console.log(done, Object.fromEntries(totals));
}
console.log({ skipped, ...Object.fromEntries(totals) });
await server.close();
