import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { bytesToString } from "../src/common/bstr.ts";
import { toDbError } from "../src/common/errors.ts";
import { Settings } from "../src/common/settings.ts";
import { LocalEngine } from "../src/engine.ts";
import { QueryContext, Session } from "../src/interpreter/context.ts";
import { executeQuery } from "../src/interpreter/execute.ts";
import { formatNode, parseStatement, type Statement } from "../src/parser/index.ts";
import { databaseDefinition } from "../src/storage/catalog.ts";
import { numberSubqueries, rows, SyncServer, splitScript } from "./rewrite-server.ts";

/**
 * Compares `EXPLAIN SYNTAX` of this engine with that of a real Proton, for all `SELECT`s of SQL tests:
 * `explain-syntax.ts <directory of the tests> <file with names of tests> <report> [part of a name or 1/8]`.
 * Each test runs its other statements on both sides, on the server in a database of its own that is dropped afterwards. Only large inserts
 * are left out.
 */

const [directory = "", list = "", report = "", only = ""] = process.argv.slice(2);
const database = `explain_test_${process.pid}`;
const server = new SyncServer();
const serverSettings = rows(server.run("SELECT name, value FROM system.settings WHERE changed FORMAT TSV")) as [string, string][];

/** Statements that reach outside of the database of the test. */
const reachesOut =
	/\b(CREATE|DROP|DETACH|ATTACH|RENAME)\s+DATABASE\b|\b(CREATE|DROP|ALTER)\s+(OR\s+REPLACE\s+)?(USER|ROLE|QUOTA|ROW\s+POLICY|SETTINGS\s+PROFILE|NAMED\s+COLLECTION|FORMAT\s+SCHEMA|DISK|STORAGE\s+POLICY|DICTIONARY|EXTERNAL|TASK|ALERT|INPUT|(AGGREGATE\s+)?FUNCTION)\b|^\s*(SYSTEM|KILL|GRANT|REVOKE|USE)\b|\bdefault\./im;

const totals = new Map<string, number>();
const count = (outcome: string): void => void totals.set(outcome, (totals.get(outcome) ?? 0) + 1);

/** A server's answer or ours: the text of a query, or an error. */
interface Explained {
	readonly code: number;
	readonly text: string;
}

const messageOf = (text: string): string =>
	/^Code: \d+\. DB::(?:Parsing)?Exception: ([\s\S]*?)\.? \(([A-Z_0-9]+)\)[\s\S]*$/.exec(text)?.[1] ?? text;

function compare(test: string, query: string, ours: Explained, theirs: Explained): void {
	let outcome: string;
	if (ours.code === 0 && theirs.code === 0) outcome = ours.text === theirs.text ? "same" : "other";
	else if (theirs.code === 0) outcome = "only here";
	else if (ours.code === 0) outcome = "only there";
	else if (ours.code !== theirs.code) outcome = "other error";
	else outcome = theirs.text.startsWith(ours.text) ? "same error" : "same code";
	count(outcome);
	if (outcome.startsWith("same") && outcome !== "same code") return;
	const lines = [
		`=== ${outcome}: ${test}`,
		query.trim(),
		"--- here",
		`${ours.code} ${ours.text}`,
		"--- there",
		`${theirs.code} ${theirs.text}`,
		"",
	];
	appendFileSync(report, lines.join("\n"), "latin1");
}

/** Runs a statement here. Gives the first column of the result. */
async function run(sql: string, session: Session): Promise<Explained> {
	const lines: string[] = [];
	try {
		const { rows: chunks } = await executeQuery(sql, new QueryContext(session));
		if (chunks) for await (const { columns, rows: size } of chunks) for (let i = 0; i < size; i++) lines.push(String(columns[0]!.get(i)));
	} catch (error) {
		const { code, message } = toDbError(error);
		return { code, text: message.replace(/\.$/, "") };
	}
	return { code: 0, text: lines.join("\n") };
}

/** Streams are kept in memory on both sides, as only their columns matter. */
function inMemory(statement: Statement): boolean {
	if (statement.kind !== "create" || statement.object !== "stream" || statement.asFunction || statement.attach) return false;
	const engine = statement.storage?.engine?.name ?? "Stream";
	if (!/^Stream$|MergeTree$/.test(engine)) return false;
	statement.storage = { kind: "storage", engine: { kind: "function", name: "Memory", args: [] } };
	return true;
}

async function runTest(name: string): Promise<void> {
	const script = bytesToString(readFileSync(`${directory}/${name}.sql`));
	if (reachesOut.test(script)) return count("skipped: reaches out of its database");
	server.run(`DROP DATABASE IF EXISTS ${database} CASCADE`);
	server.run(`CREATE DATABASE ${database}`);
	const options = { default_format: "TSVRaw", database, session_id: `${database}_${name}`, session_timeout: "60" };
	const engine = new LocalEngine();
	engine.catalog.createDatabase(databaseDefinition(database));
	const session = new Session(engine, "proton");
	session.settings = new Settings(serverSettings);
	session.currentDatabase = database;
	for (const sql of splitScript(script)) {
		let statement: Statement | undefined;
		try {
			statement = parseStatement(sql, { clickhouseCompatible: session.settings.bool("is_clickhouse_compatible") });
		} catch {
			continue;
		}
		if (statement.kind === "explain" && statement.type === "syntax") statement = statement.query!;
		if (statement.kind === "union") {
			delete statement.output;
			const query = formatNode(statement);
			const answer = server.run(`EXPLAIN SYNTAX ${query}`, options);
			const ours = await run(`EXPLAIN SYNTAX ${query}`, session);
			const theirs = numberSubqueries(answer.code ? messageOf(answer.text) : answer.text.replace(/\n$/, ""));
			compare(name, query, { ...ours, text: numberSubqueries(ours.text) }, { code: answer.code, text: theirs });
		} else if (statement.kind !== "explain" && !(statement.kind === "insert" && /\d{7}/.test(sql))) {
			const text = inMemory(statement) ? formatNode(statement) : sql;
			const ours = await run(text, session);
			const theirs = server.run(text, options);
			if (ours.code && !theirs.code) {
				count("skipped: not possible here");
				appendFileSync(report, `=== setup: ${name}\n${sql.trim()}\n${ours.code} ${ours.text}\n`, "latin1");
				break;
			}
		}
	}
	await engine.stop().catch(() => {});
	server.run(`DROP DATABASE IF EXISTS ${database} CASCADE`);
}

writeFileSync(report, "");
const part = /^(\d+)\/(\d+)$/.exec(only);
const names = readFileSync(list, "utf8")
	.split("\n")
	.filter(Boolean)
	.map((name) => name.replace(/\.sql$/, ""))
	.filter((name, i) => (part ? i % Number(part[2]) === Number(part[1]) - 1 : name.includes(only)));
for (const name of names) {
	try {
		await runTest(name);
	} catch (error) {
		if ((error as { code?: string }).code !== "ENOENT") console.log(name, error);
	}
}
console.log(Object.fromEntries(totals));
await server.close();
