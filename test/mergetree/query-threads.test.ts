import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, type TestContext, test } from "node:test";
import { promisify } from "node:util";
import { DbError } from "../../src/common/errors.ts";
import { Settings } from "../../src/common/settings.ts";
import { LocalEngine } from "../../src/engine.ts";
import { QueryContext, Session } from "../../src/interpreter/context.ts";
import { executeQuery } from "../../src/interpreter/execute.ts";
import { DiskFiles } from "../../src/storage/disk-files.ts";
import type { StreamTable } from "../../src/storage/stream/table.ts";
import { MergeThreads, type MergeThreadsOptions } from "../../src/storage/threads/merge-threads.ts";
import { Server } from "../access/support.ts";
import { openOnDisk, run, storeOf } from "./engine.ts";

// GROUP BY over large tables is shared out to other threads. Nobody should see it but for the time that it takes.

const folder = mkdtempSync(join(tmpdir(), "timeplus-query-threads-"));
after(() => rmSync(folder, { recursive: true, force: true }));

/** All that threads can do goes to them. */
const forced = { most: 2, leastRows: 0, pieceRows: 1000, onlyThreads: true };

const table = [
	"CREATE STREAM t (n int64, k uint8, s string, l low_cardinality(string), o nullable(int32), i int128) ENGINE = MergeTree ORDER BY n SETTINGS index_granularity = 256, max_bytes_to_merge_at_max_space_in_pool = 1",
	...[0, 1, 2].map(
		(part) =>
			`INSERT INTO t SELECT number + ${part * 5000} AS n, n % 7, concat('text ', to_string(n % 100)), to_string(n % 5), if(n % 3 = 0, null, n), n * 1000000007 FROM numbers(5000)`,
	),
];

const queryLog = { table: "query_log", storage: "ENGINE = MergeTree ORDER BY event_time", interval: 60_000 };

interface Opened {
	readonly engine: LocalEngine;
	readonly threads: MergeThreads;
	/** What the engine says about threads for queries. */
	readonly messages: string[];
}

async function open(t: TestContext, options: MergeThreadsOptions = {}, statements = table, isWarm = true): Promise<Opened> {
	const threads = new MergeThreads({ most: 2, queries: forced, ...options });
	const messages: string[] = [];
	const log = (_level: string, source: string, message: string): unknown => /Threads$/.test(source) && messages.push(message);
	const engine = await openOnDisk(t, { merges: threads, log, queryLog });
	await run(engine, ...statements);
	if (isWarm) await threads.warm(new QueryContext(new Session(engine)));
	return { engine, threads, messages };
}

const pause = (milliseconds: number): Promise<void> => new Promise((done) => setTimeout(done, milliseconds));

/** Rows, or the error, and what was counted. */
async function ask(engine: LocalEngine, sql: string, settings: Record<string, string> = {}) {
	const context = new QueryContext(new Session(engine), {
		settings: new Settings(Object.entries({ max_threads: "3", max_block_size: "1000", ...settings })),
	});
	const rows: unknown[][] = [];
	let error = "";
	try {
		for await (const { columns, rows: count } of (await executeQuery(sql, context)).rows ?? []) {
			for (let i = 0; i < count; i++) rows.push(columns.map((column) => column.get(i)));
		}
	} catch (thrown) {
		error = thrown instanceof DbError ? thrown.display() : String(thrown);
	}
	const { readRows, readBytes } = context.progress;
	const events = [...context.counters].filter(([event]) => !event.endsWith("TimeMicroseconds"));
	return { rows, error, readRows, readBytes, events };
}

/** Begins with a query and goes away soon after that. */
async function leave(engine: LocalEngine, sql: string, settings: Record<string, string>): Promise<string> {
	const context = new QueryContext(new Session(engine), { settings: new Settings(Object.entries({ max_threads: "3", ...settings })) });
	const { rows } = await executeQuery(sql, context);
	const iterator = rows![Symbol.asyncIterator]();
	void iterator.next().catch(() => {});
	await pause(100);
	await iterator.return?.();
	return "";
}

const shared = (pieces: number, threads = 2): string => `Grouping 15000 rows in ${pieces} pieces with ${threads} threads`;

/** A file with the code of a thread that is the real one, but for `code`, which may change what it gets and says. */
function changedThread(name: string, code: string): string {
	const file = join(folder, `${name}.mjs`);
	const real = JSON.stringify(join(import.meta.dirname, "../../src/storage/threads/merge-worker.ts"));
	writeFileSync(file, `import { parentPort } from "node:worker_threads";\nimport ${real};\n${code}`);
	return file;
}

/** Code that a thread runs when it takes the seventh piece of a query. */
const atPieceSix = (code: string): string =>
	`const { add } = Atomics; Atomics.add = (...args) => { const number = add(...args); if (number === 6) { ${code} } return number; };`;

describe("threads for queries", () => {
	test("give what one thread gives, in the same order", async (t) => {
		const { engine, messages } = await open(t);
		const alone = await openOnDisk(t, { queryLog });
		await run(alone, ...table);
		for (const sql of [
			"SELECT k, count(), sum(n), avg(n), min(s), max(s), any(s), any_last(s) FROM t GROUP BY k",
			"SELECT s, l, o, count() FROM t GROUP BY s, l, o",
			"SELECT count(), sum(i), min(o), max(o), sum(o), count(o), any(o), any_last(o) FROM t",
			"SELECT to_string(k) || l AS key, arg_min(s, n), arg_max(s, n), count_if(n > 100), sum_if(n, l = '3') FROM t WHERE s LIKE '%7%' GROUP BY key",
			"SELECT k, count() FROM t WHERE n > 20000 GROUP BY k",
			"SELECT count(), sum(n) FROM t WHERE n > 20000",
			"SELECT 1 AS one, count() FROM t WHERE n > 20000 GROUP BY one",
			"SELECT concat('{\"a\": ', to_string(k), ', \"b\": [\"', l, '\"]}')::json AS j, count(), sum(n) FROM t GROUP BY j",
			"SELECT [k, 1] AS list, (l, o) AS pair, count() FROM t GROUP BY list, pair",
			"SELECT max(to_uint8(s)) FROM t WHERE n > 7000 GROUP BY k",
		]) {
			messages.length = 0;
			assert.deepEqual(await ask(engine, sql), await ask(alone, sql), sql);
			if (!sql.includes("20000")) assert.match(messages[0]!, /^Grouping \d+ rows in \d+ pieces with 2 threads$/, sql);
		}

		const logged = async (of: LocalEngine): Promise<unknown[][]> => {
			await of.flushLogs();
			// A column of type json counts with all values of the block that it was taken from.
			const bytes = "if(query LIKE '%::json%', 0, result_bytes)";
			const numbers = `read_rows, read_bytes, result_rows, ${bytes}, map_keys(ProfileEvents), exception, used_functions, columns`;
			return run(
				of,
				`SELECT query, type, ${numbers} FROM system.query_log WHERE query LIKE '%FROM t%' AND type != 'QueryStart' ORDER BY query`,
			);
		};
		const rows = await logged(engine);
		assert.equal(rows.length, 10);
		assert.deepEqual(rows, await logged(alone));
	});

	test("leave alone what they cannot do, or not for certain", async (t) => {
		const { engine, messages } = await open(t);
		for (const [sql, reason] of [
			["SELECT k, group_array(n) FROM t GROUP BY k", "function group_array"],
			["SELECT sum(sqrt(n)) FROM t", "sum of floats, which depends on the order"],
			["SELECT k, count() FROM t GROUP BY k SETTINGS max_memory_usage = 1000000000", "the setting max_memory_usage"],
			["SELECT k, count() FROM t GROUP BY k SETTINGS max_threads = 1", "the setting max_threads"],
			["SELECT k, count() FROM t GROUP BY k SETTINGS max_local_read_bandwidth = 1000000000", "a limit for the speed of reading"],
			["SELECT k, count() FROM t GROUP BY k SETTINGS preferred_max_column_in_block_size_bytes = 1000", "the way of reading"],
		] as const) {
			messages.length = 0;
			assert.equal((await ask(engine, sql)).error, "");
			assert.deepEqual(messages, [`Grouping without threads because of ${reason}`]);
		}
	});

	test("do not help if a query may have none", async (t) => {
		const { engine, messages } = await open(t, { queries: { ...forced, most: 0 } });
		assert.equal((await ask(engine, "SELECT k, count() FROM t GROUP BY k")).rows.length, 7);
		assert.deepEqual(messages, []);
	});

	test("give work back that is too much for them", async (t) => {
		const { engine, messages } = await open(t, { queries: { ...forced, mostGroups: 100 } });
		const { rows } = await ask(engine, "SELECT n, count() FROM t GROUP BY n");
		assert.deepEqual([rows.length, new Set(rows.map(([n]) => n)).size], [15000, 15000]);
		assert.deepEqual(messages.slice(0, 2), [shared(13), "Grouping goes on without threads because of too many groups"]);
	});

	test("that end by themselves end the query, but not the engine", async (t) => {
		const file = changedThread("dies", atPieceSix("process.exit(1)"));
		const { engine, messages, threads } = await open(t, { file });
		const sql = "SELECT k, count() FROM t GROUP BY k";
		assert.match((await ask(engine, sql)).error, /A thread that worked on the query has ended.*ABORTED/s);
		assert.equal(threads.threads, 1);
		assert.deepEqual(messages, [shared(13), "A thread for merges has ended"]);
		for (let i = 0; i < 2; i++) {
			await threads.warm(new QueryContext(new Session(engine)));
			assert.match((await ask(engine, sql)).error, /ABORTED/);
		}
		// From then on, there are none.
		assert.equal(messages.at(-1), "Merges go on without threads of their own: 3 of them have ended");
		assert.equal((await ask(engine, sql)).rows.length, 7);
	});

	test("that run out of memory end the query, but not the engine", async () => {
		// A limit for the memory of the whole program would count for threads too, instead of their own.
		const { NODE_OPTIONS: _, ...env } = process.env;
		const code = atPieceSix("const all = []; while (all.length < 1e7) all.push([all.length]);");
		const from = (path: string): string => JSON.stringify(join(import.meta.dirname, path));
		const program = join(folder, "memory.ts");
		writeFileSync(
			program,
			`import { LocalEngine } from ${from("../../src/engine.ts")};
import { QueryContext, Session } from ${from("../../src/interpreter/context.ts")};
import { DiskFiles } from ${from("../../src/storage/disk-files.ts")};
import { MergeThreads } from ${from("../../src/storage/threads/merge-threads.ts")};
import { run } from ${from("engine.ts")};
const merges = new MergeThreads({ most: 2, memory: 64, file: ${JSON.stringify(changedThread("memory", code))}, queries: ${JSON.stringify(forced)} });
const engine = new LocalEngine({ files: DiskFiles.alone(${JSON.stringify(join(folder, "memory"))}), merges });
await engine.start();
await run(engine, ...${JSON.stringify(table)});
await merges.warm(new QueryContext(new Session(engine)));
const settings = "SETTINGS max_threads = 3, max_block_size = 1000";
await run(engine, "SELECT k, count() FROM t GROUP BY k " + settings).catch((error) => console.log(error.message));
console.log(await run(engine, "SELECT to_int32(count()) FROM t " + settings));
await engine.stop();`,
		);
		const flags = ["--experimental-strip-types", "--no-warnings"];
		const { stdout } = await promisify(execFile)(process.execPath, [...flags, program], { timeout: 60_000, env });
		assert.equal(
			stdout,
			"Memory limit exceeded: a thread for queries has run out of memory: While executing AggregatingTransform\n[ [ 15000 ] ]\n",
		);
	});

	/** Long enough that something can happen meanwhile. */
	const slow = "SELECT k, count(), max(match(repeat(s, 1000), '[0-9]+x[a-z]*7')) FROM t GROUP BY k";

	test("end a query that is not wanted any more, and are free again", async (t) => {
		const { engine, threads } = await open(t);
		for (const [stop, expected] of [
			[() => run(engine, "KILL QUERY WHERE query LIKE 'SELECT k, count(), max(match%' SYNC"), /QUERY_WAS_CANCELLED/],
			[
				() => [...engine.queries.values()].map(({ abort }) => abort.abort(new DbError("ABORTED", "the client has gone"))),
				/the client has gone/,
			],
		] as const) {
			const answer = ask(engine, slow);
			await pause(100);
			await stop();
			const start = performance.now();
			assert.match((await answer).error, expected);
			while (threads.idle < 2) await pause(1);
			assert.ok(performance.now() - start < 500);
		}
	});

	test("let an engine end that has just had an answer", async (t) => {
		for (let i = 0; i < 3; i++) {
			const { engine } = await open(t);
			await ask(engine, "SELECT k, count() FROM t GROUP BY k");
			// Nothing else keeps the program alive meanwhile.
			await engine.stop();
		}
	});

	test("let merges and new rows through while they work on a query", async (t) => {
		const { engine, messages, threads } = await open(t, { startSize: 0, leastSize: 0 }, [
			...table,
			"CREATE STREAM u (n int64, s string) ENGINE = MergeTree ORDER BY n SETTINGS max_bytes_to_merge_at_max_space_in_pool = 1",
			...[0, 1, 2].map((part) => `INSERT INTO u SELECT number * 3 + ${part}, repeat('x', 20) FROM numbers(3000)`),
			"CREATE STREAM v (n int64, s string)",
			"INSERT INTO v (n, s) SELECT number, 'x' FROM numbers(3000)",
		]);
		messages.length = 0;
		const ends: string[] = [];
		const query = ask(engine, slow, { max_block_size: "50" }).finally(() => ends.push("query"));
		while (messages.length === 0) await pause(1);
		assert.equal(threads.idle, 0);
		await Promise.all([
			run(engine, "OPTIMIZE STREAM u FINAL").then(() => ends.push("merge")),
			(engine.catalog.get({ database: "default", name: "v" }) as StreamTable).flush().then(() => ends.push("rows")),
		]);
		assert.deepEqual(ends.toSorted(), ["merge", "rows"]);
		assert.deepEqual(await run(engine, "SELECT count() FROM system.parts WHERE active AND table IN ('u', 'v')"), [[2n]]);
		const { rows, error } = await query;
		assert.deepEqual([error, rows.length], ["", 7]);
		assert.deepEqual(messages.slice(1), []);
	});

	test("are not there for a query while they merge", async (t) => {
		const code = `
			parentPort.on("message", ({ kind }) => kind === "merge" && Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1500));
		`;
		const { engine, messages, threads } = await open(t, { startSize: 0, leastSize: 0, most: 1, file: changedThread("merges", code) });
		const ends: string[] = [];
		const merge = run(engine, "OPTIMIZE STREAM t FINAL").then(() => ends.push("merge"));
		while (threads.idle > 0) await pause(1);
		messages.length = 0;
		assert.equal((await ask(engine, "SELECT k, count() FROM t GROUP BY k")).rows.length, 7);
		assert.deepEqual([messages, ends], [["Grouping without threads because of no free thread"], []]);
		await merge;
		assert.equal((await ask(engine, "SELECT k, count() FROM t GROUP BY k")).rows.length, 7);
		assert.match(messages[1]!, /with 1 threads$/);
	});

	test("start for a query that goes on long enough, and join it", async (t) => {
		const queries = { ...forced, onlyThreads: false, leastTime: 1 };
		const settings = { max_block_size: "100" };
		const { engine: alone } = await open(t, { queries: { most: 0 } }, table, false);
		for (let size = 1000; ; size *= 2) {
			const { engine, messages, threads } = await open(t, { queries }, table, false);
			const sql = `SELECT k, l, count(), sum(n), any(s), max(match(repeat(s, ${size}), '[0-9]+x[a-z]*7')) FROM t GROUP BY k, l`;
			const joined = await ask(engine, sql, settings);
			assert.equal(messages[0], shared(15, 0));
			while (threads.idle < 2) await pause(1);
			// They may take longer to start than the query does, if the machine is busy.
			if (messages.length < 3 && size < 20_000) continue;
			assert.match(messages[1]!, /^Grouping goes on with 1 threads, \d+ pieces are left$/);
			assert.match(messages[2]!, /^Grouping goes on with 2 threads, \d+ pieces are left$/);
			assert.deepEqual(joined, await ask(engine, sql, settings));
			assert.deepEqual(messages.slice(3), [shared(15)]);
			assert.deepEqual(joined, await ask(alone, sql, settings));
			return;
		}
	});

	test("do not start for a query that has nearly ended", async (t) => {
		const { engine, messages, threads } = await open(t, { queries: { ...forced, onlyThreads: false, leastTime: 100_000 } }, table, false);
		for (let i = 0; i < 3; i++) assert.equal((await ask(engine, "SELECT k, count() FROM t GROUP BY k")).rows.length, 7);
		assert.deepEqual([threads.threads, messages], [0, [shared(13, 0), shared(13, 0), shared(13, 0)]]);
	});

	test("query time during startup pays for the pending worker once", async (t) => {
		const leastTime = 100_000;
		const { engine, threads } = await open(t, { queries: { ...forced, onlyThreads: false, leastTime } }, table, false);
		const context = new QueryContext(new Session(engine));
		// Complete each burst synchronously, before the worker can post its ready message.
		const burst = () => {
			const work = { threads: 0, wanted: 2, join: () => assert.fail("the worker is still starting") };
			threads.help(context, work);
			threads.endHelp(work, leastTime, false);
		};
		burst();
		assert.equal(threads.threads, 0);
		burst();
		assert.equal(threads.threads, 1);
		const signal = AbortSignal.timeout(60_000);
		while (threads.idle === 0) {
			signal.throwIfAborted();
			await pause(5);
		}

		const result = await ask(engine, "SELECT k, count() FROM t GROUP BY k");
		assert.equal(result.rows.length, 7);
		assert.equal(threads.threads, 1);
	});

	test("start after many short queries", async (t) => {
		const { engine, messages, threads } = await open(t, { queries: { ...forced, onlyThreads: false, leastTime: 1500 } }, table, false);
		while (!/ with 1 threads/.test(messages.at(-1) ?? ""))
			assert.equal((await ask(engine, "SELECT k, count() FROM t GROUP BY k")).rows.length, 7);
		assert.ok(messages.length > 3, `after ${messages.length} queries`);
		assert.equal(threads.threads, 1);
	});

	test("join a query when they have merged", async (t) => {
		// The merge lasts until the query has begun.
		const sign = join(folder, "begun");
		const code = `
			import { existsSync } from "node:fs";
			parentPort.on("message", ({ kind }) => {
				while (kind === "merge" && !existsSync(${JSON.stringify(sign)})) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
			});
		`;
		const { engine, messages, threads } = await open(
			t,
			{ startSize: 0, leastSize: 0, most: 1, file: changedThread("comes", code), queries: { ...forced, onlyThreads: false } },
			[...table, "CREATE STREAM u (n int64) ENGINE = MergeTree ORDER BY n", ...[1, 2].map((n) => `INSERT INTO u VALUES (${n})`)],
		);
		const merge = run(engine, "OPTIMIZE STREAM u FINAL");
		while (threads.idle > 0) await pause(1);
		messages.length = 0;
		const query = ask(engine, slow.replace("1000", "5000"), { max_block_size: "50" });
		while (messages.length === 0) await pause(1);
		writeFileSync(sign, "");
		const { rows, error } = await query;
		await merge;
		assert.deepEqual([rows.length, error, messages[0]], [7, "", shared(15, 0)]);
		assert.match(messages[1]!, /^Grouping goes on with 1 threads/);
	});

	test("are not waited for once they merge", async (t) => {
		// The thread stands still for the time that a large merge would take.
		const code = `parentPort.on("message", ({ kind }) => kind === "merge" && Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 3000));`;
		const { engine, messages } = await open(
			t,
			{ startSize: 0, leastSize: 0, most: 1, file: changedThread("stands", code), queries: { ...forced, onlyThreads: false } },
			[...table, "CREATE STREAM u (n int64) ENGINE = MergeTree ORDER BY n", ...[1, 2].map((n) => `INSERT INTO u VALUES (${n})`)],
		);
		const sql = "SELECT k, count(), max(match(repeat(s, 100), '[0-9]+x[a-z]*7')) FROM t GROUP BY k ORDER BY k";
		const expected = (await ask(engine, sql)).rows;
		messages.length = 0;
		const ends: string[] = [];
		const query = ask(engine, sql).finally(() => ends.push("query"));
		while (messages.length === 0) await pause(1);
		const merge = run(engine, "OPTIMIZE STREAM u FINAL").then(() => ends.push("merge"));
		assert.deepEqual((await query).rows, expected);
		await merge;
		assert.deepEqual([ends, messages.length], [["query", "merge"], 1]);
	});

	test("keep to the time that a query has", async (t) => {
		// The engine itself does a part, so that there is always something to give.
		const { engine } = await open(t, { queries: { ...forced, onlyThreads: false } });
		const settings = { max_execution_time: "1", max_block_size: "250" };
		const long = slow.replace("1000", "10000");
		assert.match((await ask(engine, long, settings)).error, /Timeout exceeded: elapsed 1\.\d+ seconds, maximum: 1\..*TIMEOUT_EXCEEDED/);
		const { rows, readRows, error } = await ask(engine, long, { ...settings, timeout_overflow_mode: "break" });
		assert.equal(error, "");
		assert.equal(
			rows.reduce((sum, [, count]) => sum + Number(count), 0),
			readRows,
		);
		assert.ok(readRows > 0 && readRows < 15000);
	});

	test("know the policies for rows and the filters of a query", async (t) => {
		const own = join(folder, "policies");
		const merges = new MergeThreads({ most: 2, queries: forced });
		const messages: string[] = [];
		const log = (_level: string, source: string, message: string): unknown => source === "QueryThreads" && messages.push(message);
		const files = DiskFiles.alone(own);
		const server = new Server(files, { files, merges, log });
		t.after(() => merges.close());
		await server.prepare(
			...table,
			"CREATE USER few",
			"GRANT SELECT(k, n) ON default.t TO few",
			"CREATE ROW POLICY even ON default.t FOR SELECT USING n % 2 = 0 AND s != 'text 4' TO few",
			"CREATE ROW POLICY all ON default.t FOR SELECT USING 1 TO proton",
		);
		const settings = "SETTINGS max_threads = 3, max_block_size = 1000";
		await merges.warm(new QueryContext(new Session(new LocalEngine())));
		assert.equal(await server.as("few", `SELECT count(), sum(n) FROM t ${settings}`), "7350\t55124400");
		assert.equal(await server.as("proton", `SELECT count(), sum(n) FROM t ${settings}`), "15000\t112492500");
		const filtered = `SELECT count(), max(n) FROM t ${settings}, additional_table_filters = {'t': 'n < 5000 AND k = 3'}`;
		assert.equal(await server.as("proton", filtered), "714\t4994");
		assert.equal(await server.as("few", filtered), "350\t4994");
		assert.ok(messages.every((message) => message.endsWith("with 2 threads")));
		assert.equal(messages.length, 4);
		assert.match(await server.as("few", `SELECT s, count() FROM t GROUP BY s ${settings}`), /ACCESS_DENIED/);
		assert.equal(messages.length, 4);

		await server.prepare("CREATE QUOTA few FOR INTERVAL 1 hour MAX read_rows = 10000 TO few");
		assert.equal(await server.as("few", `SELECT count(k) FROM t WHERE n < 5000 ${settings}`), "2450");
		assert.match(
			await server.as("few", `SELECT count(k) FROM t ${settings}`),
			/has been exceeded: read_rows = 1\d+\/10000.*QUOTA_EXCEEDED/,
		);
		assert.equal(messages.length, 6);
	});

	const stops = {
		"with all its rows": {},
		"at its LIMIT": { sql: `${slow} LIMIT 1` },
		"since its rows are not wanted": { isLeft: true },
		"by KILL": {
			stop: (engine: LocalEngine) => run(engine, "KILL QUERY WHERE query LIKE 'SELECT k, count(), max(match%' SYNC"),
			error: /QUERY_WAS_CANCELLED/,
		},
		"after its time": { settings: { max_execution_time: "1" }, sql: slow.replace("1000", "10000"), error: /TIMEOUT_EXCEEDED/ },
		"with an error": { sql: slow.replace("max(", "max(throw_if(n = 14000)), max("), error: /FUNCTION_THROW_IF_VALUE_IS_NON_ZERO/ },
		"with a thread": {
			code: atPieceSix("process.exit(1)"),
			error: /ABORTED/,
		},
	};
	interface Way {
		readonly sql?: string;
		readonly settings?: Record<string, string>;
		readonly stop?: (engine: LocalEngine) => Promise<unknown>;
		readonly isLeft?: boolean;
		readonly code?: string;
		readonly error?: RegExp;
	}
	for (const [how, way] of Object.entries<Way>(stops)) {
		test(`hold the parts of a dropped table until they are done, when a query ends ${how}`, async (t) => {
			const { sql = slow, settings = {}, stop, isLeft = false, code, error = /^$/ } = way;
			const { engine, messages, threads } = await open(t, code ? { file: changedThread("ends", code) } : {});
			const { files, folder: place, parts } = storeOf(engine, "t");
			const { active } = parts;
			const readers = (): number => active.reduce((sum, part) => sum + part.readers, 0);
			messages.length = 0;
			const small = { max_block_size: "250", ...settings };
			const answer = isLeft ? leave(engine, sql, small) : ask(engine, sql, small).then((result) => result.error);
			while (messages.length === 0) await pause(1);
			await pause(30);
			assert.match(messages[0]!, /with 2 threads$/);
			assert.ok(readers() >= active.length);
			await run(engine, "DROP STREAM t");
			assert.equal(files.list(place).length > 0, true);
			await stop?.(engine);
			assert.match(await answer, error);
			for (let i = 0; i < 2000 && readers() > 0; i++) await pause(1);
			assert.deepEqual([readers(), threads.idle], [0, threads.threads]);
			for (let i = 0; i < 400 && files.list(place).length > 0; i++) await pause(5);
			assert.deepEqual(files.list(place), []);
			await pause(50);
			assert.equal(readers(), 0);
		});
	}
});
