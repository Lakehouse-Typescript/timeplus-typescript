/**
 * Runs Proton's own SQL tests with this engine and compares the output with their reference files:
 * `node conformance/sql-tests.ts <folder> [--list=file with names] [--only=regex] [--part=1/8] [--seconds=60] [--limit=20] [--workers=3] [--out=report.json]`.
 * `--seconds` counts for the whole run, `--limit` for each test.
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isMainThread, parentPort, Worker } from "node:worker_threads";
import { bytesToString, decodeUtf8 } from "../src/common/bstr.ts";
import { toDbError } from "../src/common/errors.ts";
import { Session } from "../src/interpreter/context.ts";
import { databaseDefinition } from "../src/storage/catalog.ts";
import { programPath } from "../src/storage/node-scripts.ts";
import { engineWithUsers } from "./local.ts";
import { runScript, type ScriptFailure } from "./sql-script.ts";

interface Outcome {
	readonly output: string;
	readonly failure?: ScriptFailure | undefined;
}

interface Result extends Outcome {
	readonly file: string;
	readonly verdict: "ok" | "error" | "different" | "timeout" | "crash";
	/** First line that differs. */
	readonly line?: { readonly number: number; readonly ours: string; readonly theirs: string } | undefined;
	readonly milliseconds: number;
}

/** One test in an engine of its own. */
async function runTest(path: string): Promise<Outcome> {
	const engine = engineWithUsers({ web: { fetch, streamsBodies: true }, userFunctions: { python: () => programPath("python3") } });
	const database = "test_conformance";
	engine.catalog.createDatabase(databaseDefinition(database));
	const session = new Session(engine, "proton");
	engine.access!.enter(session);
	session.currentDatabase = database;
	const parts: string[] = [];
	let failure: ScriptFailure | undefined;
	try {
		failure = await runScript(bytesToString(readFileSync(path)), session, { write: (bytes) => parts.push(bytesToString(bytes)) });
	} finally {
		await engine.stop().catch(() => {});
	}
	return { output: parts.join("").replaceAll(database, "default"), failure };
}

/** Runs tests in a thread, so that one that hangs can be ended. */
class Runner {
	#worker: Worker | undefined;
	#done: (outcome: Outcome | "timeout" | "crash") => void = () => {};

	#start(): Worker {
		const worker = new Worker(new URL(import.meta.url), { execArgv: ["--experimental-strip-types", "--no-warnings"] });
		worker.on("message", (outcome: Outcome) => this.#done(outcome));
		worker.on("error", () => {
			this.#worker = undefined;
			this.#done("crash");
		});
		return worker;
	}

	async run(path: string, milliseconds: number): Promise<Outcome | "timeout" | "crash"> {
		this.#worker ??= this.#start();
		const worker = this.#worker;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const outcome = await new Promise<Outcome | "timeout" | "crash">((resolve) => {
			this.#done = resolve;
			timer = setTimeout(() => {
				this.#worker = undefined;
				void worker.terminate();
				resolve("timeout");
			}, milliseconds);
			worker.postMessage(path);
		});
		clearTimeout(timer);
		return outcome;
	}

	async close(): Promise<void> {
		await this.#worker?.terminate();
	}
}

function judge(file: string, outcome: Outcome | "timeout" | "crash", expected: string, milliseconds: number): Result {
	if (typeof outcome === "string") return { file, verdict: outcome, output: "", milliseconds };
	const { output, failure } = outcome;
	if (failure) return { file, verdict: "error", output, failure, milliseconds };
	if (output === expected) return { file, verdict: "ok", output: "", milliseconds };
	const [ours, theirs] = [output.split("\n"), expected.split("\n")];
	const at = ours.findIndex((line, i) => line !== theirs[i]);
	const number = at < 0 ? ours.length : at;
	return {
		file,
		verdict: "different",
		output,
		line: { number: number + 1, ours: ours[number] ?? "", theirs: theirs[number] ?? "" },
		milliseconds,
	};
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
	const names = (list ? readFileSync(list, "utf8").split("\n") : readdirSync(folder)).filter((name) => name.endsWith(".sql"));
	const only = options.get("only") && new RegExp(options.get("only")!);
	const referenceOf = (name: string): string | undefined => {
		const base = join(folder, name.slice(0, -4));
		return [`${base}.reference`, `${base.replace(/\.gen$/, "")}.reference`].find((path) => existsSync(path));
	};
	const files = names.filter((name) => existsSync(join(folder, name)) && referenceOf(name) && (!only || only.test(name)));
	const [part, parts] = (options.get("part") ?? "1/1").split("/").map(Number) as [number, number];
	const queue = files.filter((_, i) => i % parts === part - 1);
	const end = performance.now() + Number(options.get("seconds") ?? 3600) * 1000;
	const limit = Number(options.get("limit") ?? 20) * 1000;
	const results: Result[] = [];
	let next = 0;
	const work = async (): Promise<void> => {
		const runner = new Runner();
		while (next < queue.length && performance.now() < end) {
			const file = queue[next++]!;
			const start = performance.now();
			const outcome = await runner.run(join(folder, file), limit);
			results.push(judge(file, outcome, bytesToString(readFileSync(referenceOf(file)!)), Math.round(performance.now() - start)));
		}
		await runner.close();
	};
	await Promise.all(Array.from({ length: Number(options.get("workers") ?? 3) }, work));
	results.sort((a, b) => (a.file < b.file ? -1 : 1));
	const out = options.get("out");
	if (out) writeFileSync(out, JSON.stringify(results, null, 1));

	const count = new Map<string, number>();
	for (const { verdict } of results) count.set(verdict, (count.get(verdict) ?? 0) + 1);
	console.log(`${results.length} of ${queue.length} tests:`, Object.fromEntries(count));
	const reasons = new Map<string, string[]>();
	for (const { file, verdict, failure, line } of results) {
		if (verdict === "ok") continue;
		const text = failure ? failure.message : line ? `different: ${line.ours} | ${line.theirs}` : verdict;
		const reason = decodeUtf8(text).replace(/\s+/g, " ").slice(0, 110);
		reasons.set(reason, [...(reasons.get(reason) ?? []), file.slice(0, 5)]);
	}
	const sorted = [...reasons].sort((a, b) => b[1].length - a[1].length).slice(0, Number(options.get("top") ?? 50));
	for (const [reason, where] of sorted) console.log(String(where.length).padStart(5), reason, ` [${where.slice(0, 3).join(" ")}]`);
}

if (isMainThread) await main();
else {
	parentPort!.on("message", async (path: string) => {
		try {
			parentPort!.postMessage(await runTest(path));
		} catch (error) {
			const { message, code } = toDbError(error);
			parentPort!.postMessage({ output: "", failure: { query: "", message, code } });
		}
	});
}
