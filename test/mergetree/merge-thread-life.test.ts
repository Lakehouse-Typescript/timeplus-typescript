import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
		assert.deepEqual([threads.threads, messages], [1, []]);
		await engine.stop();
		assert.equal(threads.threads, 0);
	});

	test("give way to the engine", { skip: process.platform !== "linux" }, async (t) => {
		const { engine } = await openWith(t);
		await fill(engine);
		await run(engine, "OPTIMIZE STREAM t FINAL");
		const niceness = (thread: string): number =>
			Number(readFileSync(`/proc/self/task/${thread}/stat`, "utf8").split(") ")[1]!.split(" ")[16]);
		const others = readdirSync("/proc/self/task").filter((thread) => thread !== String(process.pid));
		const own = niceness(String(process.pid));
		assert.equal(others.filter((thread) => niceness(thread) === 10).length, own === 10 ? others.length : 1);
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
		assert.equal(threads.threads, 0);
	});

	test("are seen in system tables", async (t) => {
		const { engine, threads } = await openWith(t);
		await fill(engine, 300_000, 2);
		const merge = run(engine, "OPTIMIZE STREAM t FINAL");
		while (threads.memory === 0) await new Promise((done) => setTimeout(done, 5));
		const merges = "SELECT result_part_name, thread_id > 1, memory_usage > 100000, rows_read > 0, merge_algorithm FROM system.merges";
		assert.deepEqual(await run(engine, merges), [["all_1_10_1", 1, 1, 1, "Horizontal"]]);
		const metrics = `SELECT metric, to_int32(value) FROM system.metrics WHERE metric IN ('Merge', 'GlobalThread', 'GlobalThreadActive') ORDER BY metric`;
		assert.deepEqual(await run(engine, metrics), [
			["GlobalThread", 2],
			["GlobalThreadActive", 2],
			["Merge", 1],
		]);
		await merge;
		assert.deepEqual(await run(engine, "SELECT to_int32(value) FROM system.metrics WHERE metric = 'MergesMutationsMemoryTracking'"), [[0]]);
	});

	test("are not more than the configuration says", async (t) => {
		const free = ["number_of_free_entries_in_pool_to_execute_mutation", "number_of_free_entries_in_pool_to_lower_max_size_of_merge"];
		const streamSettings = free.map((name) => ({ name, value: { type: "uint64", value: 1n } }) as const);
		for (const [size, expected] of [
			["1", 1],
			["2", 2],
			["100", 3],
		] as const) {
			const merges = new MergeThreads({ startSize: 0, leastSize: 0, most: 3 });
			const serverSettings = new Map([["background_pool_size", size]]);
			const engine = await openOnDisk(t, { merges, serverSettings, streamSettings });
			await run(engine, `CREATE STREAM t (a int64) ${tree.replace("ORDER", "PARTITION BY a % 5 ORDER")}`);
			await run(engine, "INSERT INTO t SELECT number FROM numbers(1000)", "INSERT INTO t SELECT number FROM numbers(1000)");
			await Promise.all([0, 1, 2, 3].map((partition) => run(engine, `OPTIMIZE STREAM t PARTITION ${partition}`)));
			assert.equal(merges.threads, expected);
			const least = `CREATE STREAM u (a int64) ${tree}, number_of_free_entries_in_pool_to_execute_mutation = 20`;
			const isRefused = await run(engine, least).then(
				() => false,
				(error) => String(error).includes(`_ratio' (${Number(size) * 2})`),
			);
			assert.equal(isRefused, size !== "100");
		}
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
		assert.deepEqual([threads.threads, foldersOf(engine)], [0, []]);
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
			`for (let i = 0; i < 4; i++) await run(engine, "OPTIMIZE STREAM t FINAL").catch((error) => console.log(error.message));
console.log(await run(engine, "SELECT to_int32(count()) FROM t"));`,
		);
		const died = "Memory limit exceeded: a thread for merges has run out of memory";
		const refused = "Memory limit exceeded: a merge like this one has run out of it before";
		assert.equal(output, [died, died, died, refused, "[ [ 2 ] ]", ""].join("\n"));
	});

	test("that cannot be started are done without", async (t) => {
		for (const [file, reason] of [
			[join(folder, "none.mjs"), /^Cannot find module /],
			[codeOf("broken", `throw new Error("not here");`), /^not here$/],
		] as const) {
			const { engine, messages } = await openWith(t, { file });
			await fill(engine);
			for (let i = 0; i < 2; i++) await run(engine, "OPTIMIZE STREAM t FINAL");
			assert.deepEqual(await run(engine, "SELECT level, to_int32(rows) FROM system.parts WHERE active AND table = 't'"), [[2, 3000]]);
			const warnings = messages.filter((message) => !message.startsWith("debug"));
			assert.equal(warnings.length, 1);
			const [before, after] = warnings[0]!.split("cannot start one: ");
			assert.equal(before, "warning: Merges go on without threads of their own: ");
			assert.match(after!, reason);
		}
	});

	test("do not keep a program alive", async () => {
		const statements = `await run(engine, "OPTIMIZE STREAM t FINAL"); console.log(merges.threads);`;
		assert.equal(await runProgram("idle", "{ startSize: 0, leastSize: 0 }", statements), "1\n");
	});
});
