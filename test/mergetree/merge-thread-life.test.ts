import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, describe, test } from "node:test";
import { promisify } from "node:util";
import type { LocalEngine } from "../../src/engine.ts";
import { MergeThreads, type MergeThreadsOptions } from "../../src/storage/threads/merge-threads.ts";
import { openOnDisk, run, storeOf } from "./engine.ts";

const folder = mkdtempSync(join(tmpdir(), "timeplus-threads-"));
after(() => rmSync(folder, { recursive: true, force: true }));

/** A file with code for a thread that is not the real one. */
function codeOf(name: string, code: string): string {
	const file = join(folder, `${name}.mjs`);
	writeFileSync(file, `import { parentPort } from "node:worker_threads";\n${code}`);
	return file;
}

interface Opened {
	readonly engine: LocalEngine;
	readonly threads: MergeThreads;
	readonly messages: string[];
}

async function openWith(t: Parameters<typeof openOnDisk>[0], options: MergeThreadsOptions = {}): Promise<Opened> {
	const threads = new MergeThreads({ startSize: 0, leastSize: 0, most: 1, ...options });
	const messages: string[] = [];
	const engine = await openOnDisk(t, {
		merges: threads,
		log: (level, source, message) => source === "MergeThreads" && messages.push(`${level}: ${message}`),
	});
	return { engine, threads, messages };
}

/** Nothing is merged unless a statement asks for it. */
const tree = "ENGINE = MergeTree ORDER BY a SETTINGS max_bytes_to_merge_at_max_space_in_pool = 1";

const fill = async (engine: LocalEngine, rows = 1000, blocks = 3): Promise<void> => {
	await run(engine, `CREATE STREAM t (a int64, b string) ${tree}`);
	for (let block = 0; block < blocks; block++) {
		await run(engine, `INSERT INTO t SELECT number, to_string(number * ${block}) FROM numbers(${rows})`);
	}
};

const foldersOf = (engine: LocalEngine): string[] => {
	const { files, folder: path } = storeOf(engine, "t");
	return files.list(path).filter((name) => name.startsWith("tmp"));
};

/** Runs statements in a program of its own, with a table `t` of two parts, and gives what it prints. */
async function runProgram(name: string, options: string, statements: string): Promise<string> {
	const from = (path: string): string => JSON.stringify(resolve(import.meta.dirname, path));
	const script = join(folder, `${name}.ts`);
	writeFileSync(
		script,
		`import { LocalEngine } from ${from("../../src/engine.ts")};
import { DiskFiles } from ${from("../../src/storage/disk-files.ts")};
import { MergeThreads } from ${from("../../src/storage/threads/merge-threads.ts")};
import { run } from ${from("engine.ts")};
const merges = new MergeThreads(${options});
const engine = new LocalEngine({ files: DiskFiles.alone(${JSON.stringify(join(folder, name))}), merges });
await engine.start();
await run(engine, "CREATE STREAM t (a int64) ${tree}", "INSERT INTO t VALUES (1)", "INSERT INTO t VALUES (2)");
${statements}`,
	);
	// A limit for the memory that is set there would count for threads too, instead of their own.
	const { NODE_OPTIONS: _, ...env } = process.env;
	const flags = ["--experimental-strip-types", "--no-warnings"];
	const { stdout } = await promisify(execFile)(process.execPath, [...flags, script], { timeout: 60_000, env });
	return stdout;
}

describe("threads for merges", () => {
	test("do what the engine asks for, and end when it ends", async (t) => {
		const { engine, threads, messages } = await openWith(t);
		await fill(engine);
		await run(engine, "OPTIMIZE STREAM t FINAL");
		const parts = await run(engine, "SELECT level, to_int32(rows) FROM system.parts WHERE active AND table = 't'");
		assert.deepEqual(parts, [[1, 3000]]);
		const sums = await run(engine, "SELECT to_int32(sum(a)), to_int32(uniq_exact(b)) FROM t");
		assert.deepEqual(sums, [[1498500, 1500]]);
		assert.deepEqual([threads.count, messages], [1, []]);
		await engine.stop();
		assert.equal(threads.count, 0);
	});

	test("leave alone what needs the engine", async (t) => {
		const { engine, messages } = await openWith(t);
		await fill(engine, 10);
		await run(engine, "ALTER STREAM t ADD COLUMN host bool DEFAULT hostname() != ''", "OPTIMIZE STREAM t FINAL");
		assert.deepEqual(await run(engine, "SELECT to_int32(count()) FROM t WHERE host"), [[30]]);
		assert.match(messages.join("\n"), /^debug: Merging into all_1_3_1 without a thread, since services\.server$/);
	});

	test("end when there was nothing to do for some time", async (t) => {
		const { engine, threads } = await openWith(t, { idleTime: 1 });
		await fill(engine);
		await run(engine, "OPTIMIZE STREAM t FINAL");
		await new Promise((done) => setTimeout(done, 50));
		assert.equal(threads.count, 0);
	});

	for (const [what, stop] of [
		["merges are not wanted", (engine: LocalEngine) => run(engine, "SYSTEM STOP MERGES")],
		["the table is dropped", (engine: LocalEngine) => run(engine, "DROP STREAM t SYNC")],
		["the engine ends", (engine: LocalEngine) => engine.stop()],
	] as const) {
		test(`stop when ${what}`, async (t) => {
			const { engine, threads } = await openWith(t);
			await fill(engine, 300_000, 2);
			const store = storeOf(engine, "t");
			const merge = assert.rejects(run(engine, "OPTIMIZE STREAM t FINAL"), /Cancelled merging parts/);
			const isWriting = (): boolean => threads.memory > 0;
			while (!isWriting()) await new Promise((done) => setTimeout(done, 5));
			await Promise.all([merge, stop(engine)]);
			assert.deepEqual(
				store.files.list(store.folder).filter((name) => name.startsWith("tmp")),
				[],
			);
		});
	}

	test("that end by themselves leave their merges to the engine", async (t) => {
		const file = codeOf("dies", `parentPort.postMessage({ kind: "ready" }); parentPort.on("message", () => process.exit(1));`);
		const { engine, threads, messages } = await openWith(t, { file });
		await fill(engine);
		for (let i = 0; i < 4; i++) {
			await run(engine, "OPTIMIZE STREAM t FINAL");
			assert.deepEqual(await run(engine, "SELECT to_int32(rows) FROM system.parts WHERE active AND table = 't'"), [[3000]]);
		}
		assert.deepEqual([threads.count, foldersOf(engine)], [0, []]);
		assert.deepEqual(
			messages.filter((message) => !message.startsWith("debug")),
			[
				...Array.from({ length: 3 }, () => "error: A thread for merges has ended"),
				"warning: Merges go on without threads of their own: 3 of them have ended",
			],
		);
	});

	test("that run out of memory do not take the engine with them", async () => {
		const code = `parentPort.postMessage({ kind: "ready" }); const all = []; parentPort.on("message", () => { for (;;) all.push([all.length]); });`;
		const output = await runProgram(
			"memory",
			`{ startSize: 0, leastSize: 0, memory: 32, file: ${JSON.stringify(codeOf("memory", code))} }`,
			`await run(engine, "OPTIMIZE STREAM t FINAL").catch((error) => console.log(error.message));
console.log(await run(engine, "SELECT to_int32(count()) FROM t"));`,
		);
		assert.equal(output, "Memory limit exceeded: a thread for merges has run out of memory\n[ [ 2 ] ]\n");
	});

	test("that cannot be started are done without", async (t) => {
		for (const [file, expected] of [
			[join(folder, "none.mjs"), []],
			[
				codeOf("broken", `throw new Error("not here");`),
				["warning: Merges go on without threads of their own: cannot start one: not here"],
			],
		] as const) {
			const { engine, messages } = await openWith(t, { file });
			await fill(engine);
			for (let i = 0; i < 2; i++) await run(engine, "OPTIMIZE STREAM t FINAL");
			assert.deepEqual(await run(engine, "SELECT level, to_int32(rows) FROM system.parts WHERE active AND table = 't'"), [[2, 3000]]);
			assert.deepEqual(
				messages.filter((message) => !message.startsWith("debug")),
				expected,
			);
		}
	});

	test("do not keep a program alive", async () => {
		const statements = `await run(engine, "OPTIMIZE STREAM t FINAL"); console.log(merges.count);`;
		assert.equal(await runProgram("idle", "{ startSize: 0, leastSize: 0 }", statements), "1\n");
	});
});
