/**
 * What queries over streams cost while rows are coming in, for this project and for a real Proton. Each gets a server of its own, and both
 * are used over HTTP by the same client:
 *
 *   node --experimental-strip-types --no-warnings bench/live.ts <folder> [--program=<bundle of src/cli.ts>] [--proton=/usr/local/bin/proton]
 *     [--only=<regex>] [--seconds=3] [--rows=2000000]
 *
 * One producer writes blocks as `RowBinary`. `events/s` count from the first insert until the result has all rows in it.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ServerProcess, sleep } from "../conformance/server-process.ts";

const options = process.argv.slice(2);
const option = (name: string): string | undefined => options.find((one) => one.startsWith(`--${name}=`))?.slice(name.length + 3);
const folder = options.find((one) => !one.startsWith("--"));
if (!folder) throw new Error("A folder for the servers is missing");
const only = new RegExp(option("only") ?? "");
const seconds = Number(option("seconds") ?? 3);
const rows = Number(option("rows") ?? 2_000_000);

const start = Date.UTC(2020, 0, 1);
const columns = "t datetime64(3, 'UTC'), i int64, k string";

/** Rows from `first` on: a time that moves on by a second each 200,000 rows, a number, and one of `keys` strings. */
function block(first: number, count: number, keys = 1000): Uint8Array {
	const text = new TextEncoder();
	const bytes = new Uint8Array(count * 40);
	const view = new DataView(bytes.buffer);
	let at = 0;
	for (let n = first; n < first + count; n++) {
		view.setBigInt64(at, BigInt(start + Math.floor(n / 200)), true);
		view.setBigInt64(at + 8, BigInt((n * 7919) % 1_000_000), true);
		const { written } = text.encodeInto(`device_${n % keys}`, bytes.subarray(at + 17));
		bytes[at + 16] = written;
		at += 17 + written;
	}
	return bytes.subarray(0, at);
}

/** One row long after all others, which closes their windows. */
function lastRow(): Uint8Array {
	const bytes = block(0, 1);
	new DataView(bytes.buffer).setBigInt64(0, BigInt(start + 86_400_000), true);
	return bytes;
}

async function insert(server: ServerProcess, stream: string, body: Uint8Array): Promise<void> {
	const query = new URLSearchParams({ query: `insert into ${stream} (t, i, k) format RowBinary` });
	const headers = { authorization: `Basic ${btoa("proton:proton@t+")}` };
	const response = await fetch(`${server.url}/?${query}`, { method: "POST", body: body as Uint8Array<ArrayBuffer>, headers });
	const text = await response.text();
	if (!response.ok || text) throw new Error(text);
}

/** The bytes that a query without an end gives, as they come. */
class Reader {
	readonly #abort = new AbortController();
	readonly #ended: Promise<void>;
	#text = "";
	#wake: (() => void) | undefined;
	#error: unknown;

	constructor(server: ServerProcess, sql: string) {
		this.#ended = this.#read(server, sql).catch((error: unknown) => {
			if (!this.#abort.signal.aborted) this.#error = error;
			this.#wake?.();
		});
	}

	async #read(server: ServerProcess, sql: string): Promise<void> {
		const response = await server.request(sql, {}, this.#abort.signal);
		const decoder = new TextDecoder();
		for await (const bytes of response.body!) {
			// Only the end is of interest.
			this.#text = (this.#text + decoder.decode(bytes, { stream: true })).slice(-200);
			if (this.#text.includes("DB::Exception")) throw new Error(`${this.#text} <- ${sql}`);
			this.#wake?.();
		}
	}

	/** The last row so far. */
	get last(): string {
		return this.#text.trimEnd().split("\n").at(-1)!;
	}

	/** Settled when the last row is the one that `isWanted` waits for. */
	async until(isWanted: (row: string) => boolean, patience = 120_000): Promise<void> {
		const end = performance.now() + patience;
		while (!isWanted(this.last)) {
			if (this.#error) throw this.#error;
			const left = end - performance.now();
			if (left <= 0) throw new Error(`Nothing more came after ${this.last}`);
			await new Promise<void>((resolve) => {
				const timer = setTimeout(resolve, left);
				this.#wake = () => {
					clearTimeout(timer);
					resolve();
				};
			});
		}
	}

	async stop(): Promise<void> {
		this.#abort.abort();
		await this.#ended;
	}
}

/** Memory of the process in MB that is not shared. */
function memoryOf(server: ServerProcess): number {
	return Number(/RssAnon:\s+(\d+)/.exec(readFileSync(`/proc/${server.pid}/status`, "utf8"))![1]) / 1024;
}

/** Milliseconds of all processors that the process has used. */
function workOf(server: ServerProcess): number {
	const fields = readFileSync(`/proc/${server.pid}/stat`, "utf8").split(") ")[1]!.split(" ");
	return 10 * (Number(fields[11]) + Number(fields[12]));
}

/** Waits until the server has nothing to do any more. */
async function quiet(server: ServerProcess): Promise<void> {
	for (let calm = 0, before = workOf(server); calm < 4; ) {
		await sleep(500);
		const now = workOf(server);
		calm = now - before < 100 ? calm + 1 : 0;
		before = now;
	}
}

interface Result {
	readonly value: number;
	readonly unit: string;
	/** True if more is better. */
	readonly isRate: boolean;
}

interface Case {
	readonly name: string;
	run(server: ServerProcess): Promise<readonly Result[]>;
}

let streams = 0;
async function newStream(server: ServerProcess, settings = ""): Promise<string> {
	const name = `events_${++streams}`;
	await server.run(`create stream ${name} (${columns}) ${settings}`);
	return name;
}

const million = (count: number, milliseconds: number): Result => ({ value: count / milliseconds / 1000, unit: "M rows/s", isRate: true });

/** How fast one producer gets rid of its blocks, and when all rows are in the parts. */
const ingest = (size: number): Case => ({
	name: `insert, blocks of ${size.toLocaleString("en")}`,
	async run(server) {
		const stream = await newStream(server);
		const bodies = Array.from({ length: 16 }, (_, i) => block(i * size, size));
		for (const body of bodies) await insert(server, stream, body);
		const begin = performance.now();
		let count = 0;
		while (performance.now() - begin < seconds * 1000) await insert(server, stream, bodies[count++ % bodies.length]!);
		const spent = performance.now() - begin;
		const all = (count + bodies.length) * size;
		while (Number(await server.run(`select count() from table(${stream})`)) < all) await sleep(20);
		const inParts = performance.now() - begin;
		await server.run(`drop stream ${stream}`);
		if (size < 100) return [{ value: count / (spent / 1000), unit: "inserts/s", isRate: true }];
		return [million(count * size, spent), { ...million(count * size, inParts), unit: "M rows/s in parts" }];
	},
});

/** From the start of an insert of one row until its result is at the client. `query` gives the sum of `i`. */
const latency = (name: string, query: string): Case => ({
	name: `latency, ${name}`,
	async run(server) {
		const stream = await newStream(server);
		const reader = new Reader(server, query.replaceAll("$S", stream));
		await sleep(1000);
		const all: number[] = [];
		const row = block(0, 1);
		const view = new DataView(row.buffer);
		for (let n = 1; n <= 300; n++) {
			view.setBigInt64(8, 1n, true);
			const begin = performance.now();
			const arrived = reader.until((last) => Number(last.split("\t")[0]) === n, 10_000).then(() => performance.now());
			await insert(server, stream, row);
			all.push((await arrived) - begin);
			await sleep(5);
		}
		await reader.stop();
		await server.run(`drop stream ${stream}`);
		all.sort((a, b) => a - b);
		const at = (part: number): number => all[Math.floor(part * all.length)]!;
		return [
			{ value: at(0.5), unit: "ms p50", isRate: false },
			{ value: at(0.99), unit: "ms p99", isRate: false },
		];
	},
});

interface Live {
	readonly name: string;
	/** Statements that come before, which may use `$S` for the stream. */
	readonly before?: readonly string[];
	readonly query: string;
	/** The number that shows that all rows are in the result. */
	readonly result?: number;
	readonly after?: readonly string[];
}

/** Events in each second while the query runs, and the time of all processors for a million of them. */
const events = ({ name, before = [], query, result = rows, after = [] }: Live): Case => ({
	name,
	async run(server) {
		const stream = await newStream(server);
		for (const sql of before) await server.run(sql.replaceAll("$S", stream));
		const reader = new Reader(server, query.replaceAll("$S", stream));
		await sleep(1000);
		const size = 65_000;
		const bodies: Uint8Array[] = [];
		for (let first = 0; first < rows; first += size) bodies.push(block(first, Math.min(size, rows - first)));
		const work = workOf(server);
		const begin = performance.now();
		for (const body of bodies) await insert(server, stream, body);
		await insert(server, stream, lastRow());
		await reader.until((last) => Number(last.split("\t")[0]) >= result);
		const spent = performance.now() - begin;
		const used = workOf(server) - work;
		await reader.stop();
		for (const sql of [...after, "drop stream $S"]) await server.run(sql.replaceAll("$S", stream));
		return [million(rows, spent), { value: used / (rows / 1e6), unit: "ms of CPU for 1M rows", isRate: false }];
	},
});

/** What the process keeps for a million groups that stay open. */
const memory = (name: string, query: string): Case => ({
	name: `memory, ${name}`,
	async run(server) {
		const stream = await newStream(server);
		const count = 1_000_000;
		for (let first = 0; first < count; first += 50_000) await insert(server, stream, block(first, 50_000, count));
		await quiet(server);
		const before = memoryOf(server);
		const reader = new Reader(server, query.replaceAll("$S", stream));
		await sleep(1000);
		await quiet(server);
		const after = memoryOf(server);
		await reader.stop();
		await server.run(`drop stream ${stream}`);
		return [{ value: after - before, unit: "MB", isRate: false }];
	},
});

const sum = (inner: string, settings = ""): string => `select sum(c) from (${inner}) emit on update${settings}`;
const oldest = " settings seek_to = 'earliest'";

const cases: readonly Case[] = [
	ingest(1),
	ingest(1000),
	ingest(65_000),
	latency("one row through", "select row_number() + 1 from $S"),
	latency("global sum", "select sum(i) from $S emit on update"),
	latency("sum by a string", "select sum(i) from $S group by k emit on update"),
	events({
		name: "events, filter and count",
		query: "select count() from $S where i % 10 < 11 and k like 'dev%' emit on update",
		result: rows + 1,
	}),
	events({
		name: "events, count and sum by a string",
		query: sum("select k, count() as c, sum(i) from $S group by k emit changelog periodic 50ms"),
	}),
	events({
		name: "events, tumble by a string",
		query: sum("select window_start, k, count() as c, sum(i) from tumble($S, t, 1s) group by window_start, k"),
	}),
	events({
		name: "events, hop of 3 windows by a string",
		query: sum("select window_start, k, count() as c from hop($S, t, 1s, 3s) group by window_start, k"),
		result: rows * 3,
	}),
	events({
		name: "events, session by a string",
		query: sum("select window_start, k, count() as c from session($S, t, 1s, 1h) group by window_start, k"),
	}),
	events({
		name: "events, join with a table",
		before: [
			"create stream $S_names (k string, name string)",
			"insert into $S_names (k, name) select concat('device_', to_string(number)), to_string(number) from numbers(1000)",
			"select sleep(2) format Null",
		],
		query: "select count(name) from $S join table($S_names) as n on $S.k = n.k emit on update",
		result: rows + 1,
		after: ["drop stream $S_names"],
	}),
	events({
		name: "events, join with a keyed stream",
		before: [
			"create stream $S_names (k string, name string) primary key k settings mode = 'versioned_kv'",
			"insert into $S_names (k, name) select concat('device_', to_string(number)), to_string(number) from numbers(1000)",
			"select sleep(2) format Null",
		],
		query: "select count(name) from $S join $S_names as n on $S.k = n.k emit on update",
		result: rows + 1,
		after: ["drop stream $S_names"],
	}),
	events({
		name: "events, materialized view of a tumble",
		before: [
			"create stream $S_target (c uint64)",
			"create materialized view $S_view into $S_target as select count() as c from tumble($S, t, 1s) group by window_start, k",
			"select sleep(2) format Null",
		],
		query: "select sum(c) from $S_target emit on update",
		after: ["drop view $S_view", "drop stream $S_target"],
	}),
	memory("1M open groups of strings", `select window_start, k, count(), sum(i) from tumble($S, t, 1h) group by window_start, k${oldest}`),
	memory("1M open groups of numbers", `select window_start, i, count(), sum(i) from tumble($S, t, 1h) group by window_start, i${oldest}`),
];

const servers: readonly (readonly [string, ServerProcess])[] = [
	["here", new ServerProcess({ folder: join(folder, "own"), port: 28310, program: option("program") })],
	["Proton", new ServerProcess({ folder: join(folder, "real"), port: 28330, program: option("proton") ?? "/usr/local/bin/proton" })],
];

const shown = (value: number): string => (value >= 100 ? value.toFixed(0) : value.toFixed(2));

try {
	for (const [, server] of servers) await server.start();
	console.log("| | here | Proton | here / Proton |\n|---|---|---|---|");
	for (const one of cases) {
		if (!only.test(one.name)) continue;
		const results: (readonly Result[])[] = [];
		for (const [title, server] of servers) {
			try {
				results.push(await one.run(server));
			} catch (error) {
				console.error(`${title}, ${one.name}: ${error}`);
				results.push([]);
			}
		}
		const [own = [], real = []] = results;
		for (const [i, { value, unit }] of (own.length > 0 ? own : real).entries()) {
			const [a, b] = [own[i] && value, real[i]?.value];
			console.log(
				`| ${one.name}, ${unit} | ${a === undefined ? "–" : shown(a)} | ${b === undefined ? "–" : shown(b)} | ${a && b ? (a / b).toFixed(2) : "–"} |`,
			);
		}
	}
} finally {
	for (const [, server] of servers) await server.stop();
}
process.exit(0);
