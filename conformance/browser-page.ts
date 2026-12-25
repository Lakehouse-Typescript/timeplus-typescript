/** The part of browser-tests.ts that runs in the page: SQL tests, and what an application does with streams. */
import { bytesToString } from "../src/common/bstr.ts";
import { toDbError } from "../src/common/errors.ts";
import { MemoryFiles, Timeplus, TimeplusError } from "../src/index.ts";
import { Session } from "../src/interpreter/context.ts";
import { databaseDefinition } from "../src/storage/catalog.ts";
import type { Outcome } from "./sql-results.ts";
import { runScript, type ScriptFailure } from "./sql-script.ts";

/** What is used of a browser beyond what Node.js has too. */
interface WebWorker {
	onmessage: (event: { readonly data: string | undefined }) => void;
	onerror: (event: { readonly message: string }) => void;
	postMessage(data: unknown): void;
	terminate(): void;
}
declare const Worker: new (url: string, options: { type: "module" }) => WebWorker;
interface WorkerScope {
	readonly document?: unknown;
	onmessage: (event: { readonly data: readonly [name: string, origin: string] }) => void;
	postMessage(data: unknown): void;
}

/** Runs one test, a byte string, in an engine of its own, as the user that Proton has for tests. */
async function runTest(text: string): Promise<Outcome> {
	const db = await Timeplus.open();
	await db.exec("CREATE USER proton IDENTIFIED BY 'proton@t+'; GRANT ALL ON *.* TO proton WITH GRANT OPTION");
	const { engine } = db;
	const database = "test_conformance";
	engine.catalog.createDatabase(databaseDefinition(database));
	const session = new Session(engine, "proton");
	engine.access!.enter(session);
	session.currentDatabase = database;
	const parts: string[] = [];
	let failure: ScriptFailure | undefined;
	try {
		failure = await runScript(text, session, { write: (bytes) => parts.push(bytesToString(bytes)) });
	} catch (error) {
		const { message, code } = toDbError(error);
		failure = { query: "", message, code };
	} finally {
		await db.close().catch(() => {});
	}
	return { output: parts.join("").replaceAll(database, "default"), failure };
}

function same(found: unknown, wanted: unknown): void {
	const [a, b] = [found, wanted].map((value) => JSON.stringify(value, (_, part) => (typeof part === "bigint" ? `${part}n` : part)));
	if (a !== b) throw new Error(`${a} is there and not ${b}`);
}

const errorOf = async (work: Promise<unknown>): Promise<unknown> => {
	try {
		await work;
	} catch (error) {
		return error;
	}
	throw new Error("No error came");
};

const codeOf = async (work: Promise<unknown>): Promise<string> => {
	const error = await errorOf(work);
	return error instanceof TimeplusError ? error.codeName : String(error);
};

async function take<Row>(rows: AsyncIterable<Row>, count: number): Promise<Row[]> {
	const taken: Row[] = [];
	for await (const row of rows) if (taken.push(row) === count) break;
	return taken;
}

const pause = (milliseconds: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, milliseconds));

const readings = [
	{ sensor: "roof", celsius: 20, at: "2026-01-01 12:00:10" },
	{ sensor: "roof", celsius: 21, at: "2026-01-01 12:00:50" },
	{ sensor: "roof", celsius: 25, at: "2026-01-01 12:01:20" },
	{ sensor: "roof", celsius: 30, at: "2026-01-01 12:02:20" },
];
const perMinute = `SELECT to_string(window_start) AS minute, avg(celsius) AS average, count() AS n
	FROM tumble(readings, at, 1m) GROUP BY window_start, sensor`;
const minutes = [
	{ minute: "2026-01-01 12:00:00.000", average: 20.5, n: 2n },
	{ minute: "2026-01-01 12:01:00.000", average: 25, n: 1n },
];

/** Whether the policy of the page forbids code that is made from text. */
const isStrict = ((): boolean => {
	try {
		return new Function("return false")();
	} catch {
		return true;
	}
})();

/** What an application does; `origin` is the address of the page. */
const uses: Readonly<Record<string, (db: Timeplus, origin: string) => Promise<void>>> = {
	async "windows over a stream while rows come"(db) {
		await db.exec("CREATE STREAM readings (sensor string, celsius float64, at datetime64(3))");
		const windows = await db.stream(perMinute);
		const taken = take(windows, 2);
		for (const reading of readings) {
			await db.insert("readings", [reading]);
			await pause(20);
		}
		same(await taken, minutes);
	},

	async "a materialized view"(db) {
		await db.exec("CREATE STREAM readings (sensor string, celsius float64, at datetime64(3))");
		await db.exec(`CREATE MATERIALIZED VIEW per_minute AS ${perMinute}`);
		const live = await db.stream("SELECT minute, average, n FROM per_minute");
		await db.insert("readings", readings);
		same(await take(live, 2), minutes);
		same((await db.query("SELECT minute, average, n FROM table(per_minute) ORDER BY minute")).rows, minutes);
	},

	async "a query that waits ends with an AbortSignal"(db) {
		await db.exec("CREATE STREAM s (a int32)");
		const controller = new AbortController();
		const rows = await db.stream("SELECT a FROM s", {}, { signal: controller.signal });
		const taken = errorOf(take(rows, 1));
		await pause(50);
		controller.abort();
		same((await taken) === controller.signal.reason, true);
		await pause(50);
		same((await db.query("SELECT count() AS n FROM system.processes WHERE query LIKE '%FROM s%' AND query NOT LIKE '%system%'")).rows, [
			{ n: 0n },
		]);
	},

	async "a query that calculates ends with an AbortSignal"(db) {
		const start = performance.now();
		const signal = AbortSignal.timeout(200);
		const error = await errorOf(db.query("SELECT sum(city_hash64(number)) FROM numbers(1000000000000)", {}, { signal }));
		same(error === signal.reason, true);
		if (performance.now() - start > 5000) throw new Error("It took long to end");
	},

	async "functions in JavaScript"(db) {
		if (isStrict) {
			const twice = "CREATE FUNCTION twice(value float64) RETURNS float64 LANGUAGE JAVASCRIPT AS $$ function twice(v) { return v; } $$";
			same(await codeOf(db.exec(twice)), "UDF_COMPILE_ERROR");
			return;
		}
		await db.exec(`
			CREATE FUNCTION twice(value float64) RETURNS float64 LANGUAGE JAVASCRIPT AS $$
				function twice(values) { return values.map((value) => value * 2); }
			$$;
			CREATE AGGREGATE FUNCTION longest(value string) RETURNS string LANGUAGE JAVASCRIPT AS $$
				{
					initialize: function() { this.found = ""; },
					process: function(values) { for (const value of values) if (value.length > this.found.length) this.found = value; },
					finalize: function() { return this.found; },
					serialize: function() { return this.found; },
					deserialize: function(text) { this.found = text; },
					merge: function(text) { if (text.length > this.found.length) this.found = text; }
				}
			$$;
		`);
		same((await db.query("SELECT twice(1.5) AS a, longest(repeat('x', number)) AS b FROM numbers(4)")).rows, [{ a: 3, b: "xxx" }]);
		await db.exec("CREATE STREAM words (word string)");
		const taken = take(await db.stream("SELECT longest(word) AS w, twice(count()) AS n FROM words EMIT ON UPDATE"), 1);
		await db.insert("words", [{ word: "a" }, { word: "über" }]);
		same(await taken, [{ w: "über", n: 4 }]);
	},

	async "files of all kinds"(db) {
		const rows = "SELECT number AS n, to_string(number) AS s, [number, number] AS a FROM numbers(50000)";
		for (const [i, format] of ["Parquet", "ArrowStream", "ORC", "Avro", "Native", "JSONEachRow", "CSV"].entries()) {
			await db.exec(`CREATE STREAM copy${i} (n uint64, s string, a array(uint64)) ENGINE = MergeTree ORDER BY n`);
			await db.insertFormat(`copy${i}`, format, await (await db.queryFormat(rows, format)).bytes());
			same((await db.query(`SELECT count() AS c, sum(n) AS n, sum(length(s)) AS s, sum(a[2]) AS a FROM copy${i}`)).rows, [
				{ c: 50000n, n: 1249975000n, s: 238890n, a: 1249975000n },
			]);
		}
	},

	async "data from the address of the page"(db, origin) {
		const { rows } = await db.query(`SELECT sum(a) AS a FROM url('${origin}/numbers.csv', 'CSV', 'a int32')`);
		same(rows, [{ a: 6n }]);
	},

	async "data that is there when the database opens again"() {
		const files = new MemoryFiles();
		const first = await Timeplus.open({ files });
		await first.exec("CREATE STREAM kept (a int32)");
		await first.insert("kept", [{ a: 1 }, { a: 2 }]);
		await first.close();
		const second = await Timeplus.open({ files });
		same((await second.query("SELECT sum(a) AS a FROM table(kept)")).rows, [{ a: 3n }]);
		await second.close();
	},

	async "errors that say what a page has not"(db, origin) {
		const failing: Record<string, string> = {
			"SELECT * FROM file('a.csv', 'CSV', 'a int32')": "FILE_DOESNT_EXIST",
			[`SELECT * FROM url('${origin}/nothing.csv', 'CSV', 'a int32')`]: "RECEIVED_ERROR_FROM_REMOTE_IO_SERVER",
			"SELECT * FROM remote('other:8463', system.one)": "SUPPORT_IS_DISABLED",
			"CREATE EXTERNAL STREAM topic (a string) SETTINGS type = 'kafka', brokers = 'other:9092', topic = 't'": "NOT_IMPLEMENTED",
			"CREATE FUNCTION f(a int32) RETURNS int32 LANGUAGE PYTHON AS $$\ndef f(a): return a\n$$": "RESOURCE_NOT_INITED",
		};
		same(
			await Promise.all(Object.keys(failing).map((sql) => codeOf(db.stream(sql).then((rows) => take(rows, 1))))),
			Object.values(failing),
		);
	},
};

async function runUse(name: string, origin: string): Promise<string | undefined> {
	const db = await Timeplus.open();
	try {
		await uses[name]!(db, origin);
		return undefined;
	} catch (error) {
		return error instanceof Error ? (error.stack ?? error.message) : String(error);
	} finally {
		await db.close();
	}
}

/** The same with the database in a worker, so that the page itself stays free. */
function runUseInWorker(name: string, origin: string): Promise<string | undefined> {
	const worker = new Worker("page.js", { type: "module" });
	return new Promise<string | undefined>((resolve) => {
		worker.onmessage = ({ data }) => resolve(data);
		worker.onerror = ({ message }) => resolve(`The worker has failed: ${message}`);
		worker.postMessage([name, origin]);
	}).finally(() => worker.terminate());
}

const scope = globalThis as unknown as WorkerScope;
if (scope.document) Object.assign(scope, { runTest, runUse, runUseInWorker, uses: Object.keys(uses) });
else scope.onmessage = async ({ data: [name, origin] }) => scope.postMessage(await runUse(name, origin));
