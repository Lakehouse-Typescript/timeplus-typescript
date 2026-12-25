/**
 * Runs the queries of Proton's own tests that need no streams here and on a running Proton, and compares the rows:
 * `node conformance/selects.ts <folder with .sql files> [--only=text] [--list=file with names] [--out=report.json] [--cache=file] [--workers=3] [--part=1/8] [--seconds=60]`.
 * What was not run when the time is over is left out of the report; answers of the real server are kept in the cache.
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isMainThread, parentPort, Worker } from "node:worker_threads";
import { bytesToString, decodeUtf8 } from "../src/common/bstr.ts";
import { toDbError } from "../src/common/errors.ts";
import { parseStatements, walk } from "../src/parser/index.ts";
import { runLocally } from "./local.ts";
import { reference } from "./reference.ts";

interface Query {
	readonly file: string;
	readonly sql: string;
	readonly settings: Record<string, string>;
}

interface Answer {
	readonly text: string;
	readonly code: number;
}

type Verdict = "same" | "other order" | "different" | "error here" | "no error here" | "other error" | "timeout" | "not repeatable";

const TIMEOUT = 10_000;
const systemTables = new Set(["one", "numbers", "numbers_mt", "zeros", "zeros_mt"]);
const tableFunctions = new Set(["numbers", "numbers_mt", "zeros", "zeros_mt", "values", "view", "null"]);

/** True if the query reads nothing that another statement has to make first. */
function isAlone(statement: object): boolean {
	let alone = true;
	const names = new Set<string>();
	walk(statement as never, (node) => {
		if (node.kind === "with_subquery") names.add((node as unknown as { name: string }).name);
		return true;
	});
	walk(statement as never, (node) => {
		if (node.kind !== "table_expression") return true;
		const { table, function: call } = node as { table?: { parts: string[] }; function?: { name: string } };
		if (call && !tableFunctions.has(call.name)) alone = false;
		if (table) {
			const [name, database] = [table.parts.at(-1)!, table.parts.at(-2)];
			if (!(database === "system" ? systemTables.has(name) : !database && names.has(name))) alone = false;
		}
		return true;
	});
	return alone;
}

function collect(folder: string, files: readonly string[]): Query[] {
	const seen = new Set<string>();
	const queries: Query[] = [];
	for (const file of files) {
		const text = bytesToString(readFileSync(join(folder, file)));
		const settings: Record<string, string> = {};
		let statements: ReturnType<typeof parseStatements>;
		try {
			statements = parseStatements(text);
		} catch {
			continue;
		}
		for (const { statement, begin, end } of statements) {
			if (statement.kind === "set") {
				for (const { name, value } of (statement as { changes?: { name: string; value?: { value?: unknown } }[] }).changes ?? []) {
					settings[name] = decodeUtf8(String(value?.value === true ? 1 : value?.value === false ? 0 : (value?.value ?? "")));
				}
			}
			if (statement.kind !== "union" || !isAlone(statement)) continue;
			const sql = text.slice(begin, end).trim();
			const key = JSON.stringify([sql, settings]);
			if (seen.has(key)) continue;
			seen.add(key);
			queries.push({ file, sql, settings: { ...settings } });
		}
	}
	return queries;
}

const sorted = (text: string): string => text.split("\n").sort().join("\n");

function judge(ours: Answer, theirs: Answer): Verdict {
	if (ours.code === -1) return "timeout";
	if (ours.code !== 0) return theirs.code === 0 ? "error here" : ours.code === theirs.code ? "same" : "other error";
	if (theirs.code !== 0) return "no error here";
	if (ours.text === theirs.text) return "same";
	return sorted(ours.text) === sorted(theirs.text) ? "other order" : "different";
}

async function ask({ sql, settings }: Query): Promise<Answer> {
	const { text, bytes, code } = await reference(decodeUtf8(sql), "TabSeparated", { max_execution_time: "10", ...settings });
	return { text: code === 0 ? bytesToString(bytes) : text.slice(0, 400), code };
}

/** Runs queries in a thread of its own, so that one that hangs can be ended. */
class LocalRunner {
	#worker: Worker | undefined;
	#done: (answer: Answer) => void = () => {};

	#start(): Worker {
		const worker = new Worker(new URL(import.meta.url), { execArgv: ["--experimental-strip-types", "--no-warnings"] });
		worker.on("message", (answer: Answer) => this.#done(answer));
		worker.on("error", (error) => {
			this.#worker = undefined;
			this.#done({ text: String(error), code: -1 });
		});
		return worker;
	}

	async run(query: Query): Promise<Answer> {
		this.#worker ??= this.#start();
		const worker = this.#worker;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const answer = await new Promise<Answer>((resolve) => {
			this.#done = resolve;
			timer = setTimeout(() => {
				this.#worker = undefined;
				void worker.terminate();
				resolve({ text: "timeout", code: -1 });
			}, TIMEOUT);
			worker.postMessage(query);
		});
		clearTimeout(timer);
		return answer;
	}

	async close(): Promise<void> {
		await this.#worker?.terminate();
	}
}

async function main(): Promise<void> {
	const options = new Map<string, string>();
	const [folder] = process.argv.slice(2).filter((arg) => {
		const found = /^--(\w+)=(.*)$/.exec(arg);
		if (found) options.set(found[1]!, found[2]!);
		return !found;
	});
	if (!folder) throw new Error("Which folder has the tests?");
	const list = options.get("list");
	let files = list ? readFileSync(list, "utf8").split("\n").filter(Boolean) : readdirSync(folder).filter((name) => name.endsWith(".sql"));
	files = files.filter((name) => existsSync(join(folder, name)));
	const only = options.get("only") && new RegExp(options.get("only")!, "i");
	const queries = collect(folder, files).filter(({ file, sql }) => !only || only.test(file) || only.test(sql));

	const [part, parts] = (options.get("part") ?? "1/1").split("/").map(Number) as [number, number];
	const queue = queries.filter((_, i) => i % parts === part - 1);
	const end = performance.now() + Number(options.get("seconds") ?? 3600) * 1000;

	const cacheFile = options.get("cache");
	const cache = new Map<string, Answer>(cacheFile && existsSync(cacheFile) ? JSON.parse(readFileSync(cacheFile, "utf8")) : []);
	const results: (Query & { verdict: Verdict; ours: Answer; theirs: Answer })[] = [];
	let next = 0;
	const work = async (): Promise<void> => {
		const runner = new LocalRunner();
		while (next < queue.length && performance.now() < end) {
			const query = queue[next++]!;
			const key = JSON.stringify([query.sql, query.settings]);
			const known = cache.get(key);
			const [ours, theirs] = await Promise.all([runner.run(query), known ?? ask(query)]);
			cache.set(key, theirs);
			let verdict = judge(ours, theirs);
			if (verdict === "different" && (await ask(query)).text !== theirs.text) verdict = "not repeatable";
			results.push({ ...query, verdict, ours, theirs });
		}
		await runner.close();
	};
	await Promise.all(Array.from({ length: Number(options.get("workers") ?? 3) }, work));
	if (cacheFile) writeFileSync(cacheFile, JSON.stringify([...cache]));
	const out = options.get("out");
	if (out) writeFileSync(out, JSON.stringify(results, null, 1));

	const count = new Map<string, number>();
	for (const { verdict } of results) count.set(verdict, (count.get(verdict) ?? 0) + 1);
	console.log(`${results.length} of ${queue.length} queries:`, Object.fromEntries(count));
	const reasons = new Map<string, number>();
	for (const { verdict, ours } of results) {
		if (verdict !== "error here") continue;
		const reason = ours.text.replace(/\s+/g, " ").slice(0, 90);
		reasons.set(reason, (reasons.get(reason) ?? 0) + 1);
	}
	for (const [reason, times] of [...reasons].sort((a, b) => b[1] - a[1]).slice(0, 60)) console.log(String(times).padStart(5), reason);
}

if (isMainThread) await main();
else {
	parentPort!.on("message", async ({ sql, settings }: Query) => {
		try {
			parentPort!.postMessage({ text: bytesToString(await runLocally(sql, "TabSeparated", settings)), code: 0 });
		} catch (error) {
			const failure = toDbError(error);
			parentPort!.postMessage({ text: failure.message, code: failure.code });
		}
	});
}
