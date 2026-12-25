/**
 * Runs Proton's own SQL tests with this engine and compares the output with their reference files:
 * `node conformance/sql-tests.ts <folder> [--list=file with names] [--only=regex] [--part=1/8] [--seconds=60] [--limit=20] [--workers=3] [--out=report.json]`.
 * `--seconds` counts for the whole run, `--limit` for each test.
 */
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isMainThread, parentPort, Worker } from "node:worker_threads";
import { clientFormatServices } from "../src/client/schema-files.ts";
import { bytesToString } from "../src/common/bstr.ts";
import { toDbError } from "../src/common/errors.ts";
import { Session } from "../src/interpreter/context.ts";
import { databaseDefinition } from "../src/storage/catalog.ts";
import { DiskFiles } from "../src/storage/disk-files.ts";
import { programPath } from "../src/storage/node-scripts.ts";
import { engineWithUsers } from "./local.ts";
import { type Outcome, type SqlTest, SqlTestRun } from "./sql-results.ts";
import { runScript, type ScriptFailure } from "./sql-script.ts";

/** One test in an engine of its own. */
async function runTest(path: string): Promise<Outcome> {
	const engine = engineWithUsers({
		web: { fetch, streamsBodies: true },
		userFunctions: { python: () => programPath("python3") },
		temporary: { files: new DiskFiles(tmpdir()) },
	});
	const database = "test_conformance";
	engine.catalog.createDatabase(databaseDefinition(database));
	const session = new Session(engine, "proton");
	engine.access!.enter(session);
	session.currentDatabase = database;
	const parts: string[] = [];
	let failure: ScriptFailure | undefined;
	try {
		failure = await runScript(bytesToString(readFileSync(path)), session, {
			services: clientFormatServices("."),
			write: (bytes) => parts.push(bytesToString(bytes)),
		});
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

	async run({ path }: SqlTest, limit: number): Promise<Outcome | "timeout" | "crash"> {
		this.#worker ??= this.#start();
		const worker = this.#worker;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const outcome = await new Promise<Outcome | "timeout" | "crash">((resolve) => {
			this.#done = resolve;
			timer = setTimeout(() => {
				this.#worker = undefined;
				void worker.terminate();
				resolve("timeout");
			}, limit);
			worker.postMessage(path);
		});
		clearTimeout(timer);
		return outcome;
	}

	async close(): Promise<void> {
		await this.#worker?.terminate();
	}
}

if (isMainThread) {
	const run = new SqlTestRun(process.argv.slice(2));
	await run.run(() => new Runner());
	run.report();
} else {
	parentPort!.on("message", async (path: string) => {
		try {
			parentPort!.postMessage(await runTest(path));
		} catch (error) {
			const { message, code } = toDbError(error);
			parentPort!.postMessage({ output: "", failure: { query: "", message, code } });
		}
	});
}
