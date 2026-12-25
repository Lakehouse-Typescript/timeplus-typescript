/**
 * Steady work for some minutes: inserts, windows and aggregations that do not end, two views, and short queries in between. Tells what
 * the server takes and how fast it answers at the start and at the end, to find what grows.
 *
 * node conformance/long-run.ts --folder=/tmp/long [--program=…] [--port=27300] [--minutes=10] [--rate=20000]
 */

import { rmSync } from "node:fs";
import { parseArgs } from "node:util";
import { ServerProcess, sleep } from "./server-process.ts";

const { values: options } = parseArgs({
	options: {
		folder: { type: "string", default: "/tmp/long" },
		program: { type: "string" },
		port: { type: "string", default: "27300" },
		minutes: { type: "string", default: "10" },
		rate: { type: "string", default: "20000" },
	},
});
const rate = Number(options.rate);
const server = new ServerProcess({
	folder: options.folder!,
	port: Number(options.port),
	program: options.program,
	isWatched: true,
	nodeOptions: ["--expose-gc", ...(process.env.NODE_ARGS?.split(" ") ?? [])],
	// Small files, so that old ones have to go away while the program runs.
	config: { "data.datastore.log.segment_size": String(16 << 20), "data.datastore.log.min_size_to_keep": String(32 << 20) },
});
const batch = 1000;
/** Rows with these ids are waited for by somebody. */
const markedEvery = rate / 4;

let failures = 0;
function check(isGood: boolean, what: string): void {
	if (!isGood) failures++;
	console.log(`${isGood ? "ok  " : "BAD "} ${what}`);
}

const count = async (sql: string): Promise<number> => Number(await server.run(sql));
const part = (times: readonly number[], share: number): number =>
	times.toSorted((a, b) => a - b)[Math.min(times.length - 1, Math.floor(times.length * share))] ?? 0;

/** What has come since the last look. */
class Delays {
	#times: number[] = [];

	add(time: number): void {
		this.#times.push(time);
	}

	take(): { half: number; most: number } {
		const times = this.#times;
		this.#times = [];
		return { half: Math.round(part(times, 0.5)), most: Math.round(part(times, 0.99)) };
	}
}

const abort = new AbortController();
const inserts = new Delays();
const arrivals = new Delays();
const sent = new Map<number, number>();
let rows = 0;
let isOver = false;

/** Reads a query that does not end and hands its lines on. */
async function follow(sql: string, take: (fields: string[]) => void, signal = abort.signal): Promise<void> {
	try {
		const response = await server.request(sql, {}, signal);
		const decoder = new TextDecoder();
		let rest = "";
		for await (const bytes of response.body!) {
			const lines = (rest + decoder.decode(bytes, { stream: true })).split("\n");
			rest = lines.pop()!;
			// The break behind a row comes with the next row. A dot says that the row is there.
			if (rest.endsWith("\t.")) {
				lines.push(rest);
				rest = "";
			}
			for (const line of lines) if (line !== "") take(line.split("\t"));
		}
		if (!signal.aborted) check(false, `${sql} has ended: ${rest.slice(0, 300)}`);
	} catch (error) {
		if (!signal.aborted) check(false, `${sql}: ${error}`);
	}
}

async function insertAll(): Promise<void> {
	const begin = performance.now();
	const running = new Set<Promise<void>>();
	while (!isOver) {
		const due = Math.floor(((performance.now() - begin) / 1000) * rate);
		while (rows + batch <= due && running.size < 8) {
			const first = rows;
			rows += batch;
			const lines: string[] = [];
			for (let id = first; id < rows; id++) lines.push(`(${id}, ${id % 1000}, ${(id * 7919) % 100_003}, 'name ${id % 317}')`);
			const start = performance.now();
			for (let id = first; id < rows; id++) if (id % markedEvery === 0) sent.set(id, start);
			const insert = server.run(`insert into events (id, k, v, name) values ${lines.join(", ")}`).then(
				() => inserts.add(performance.now() - start),
				(error) => check(false, `insert: ${error}`),
			);
			running.add(insert);
			insert.finally(() => running.delete(insert));
		}
		await (running.size >= 8 ? Promise.race(running) : sleep(5));
	}
	await Promise.all(running);
}

/** Small things that come and go: whatever the server keeps of them would add up. */
async function comeAndGo(): Promise<void> {
	for (let round = 0; !isOver; round++) {
		await server.run("select 1");
		await server.run("select count(), max(id) from table(events) where k = 5");
		await server.query("select no_such_column from table(events)");
		const leaving = new AbortController();
		const left = follow(`select id from events where k = ${round % 1000}`, () => {}, leaving.signal);
		await sleep(400);
		leaving.abort();
		await left;
		if (round % 20 === 0) {
			await server.run(`create stream short${round} (a int32)`);
			await server.run(`create materialized view short_view${round} as select sum(a) from short${round}`);
			await server.run(`insert into short${round} (a) values (1)`);
			await server.run(`drop view short_view${round}`);
			await server.run(`drop stream short${round}`);
		}
		await sleep(400);
	}
}

const sizes = `select
	(select count() from system.parts where active and table = 'events'),
	(select count() from system.parts where not active),
	(select count() from system.processes)`;

interface Look {
	readonly heap: number;
	readonly buffers: number;
	readonly rss: number;
	readonly arrival: number;
}

async function look(minute: number, seconds: number): Promise<Look> {
	const usage = server.usage.slice(-seconds);
	// Right after memory was collected is what is really needed.
	const least = (values: number[]): number => Math.round(Math.min(...values));
	const heap = least(usage.map((one) => one.heap));
	const buffers = least(usage.map((one) => one.buffers));
	const rss = Math.round(usage.at(-1)!.rss);
	const pause = Math.max(...usage.map((one) => one.work));
	const resources = Object.entries(usage.at(-1)!.resources).map(([kind, many]) => `${kind.replace("Wrap", "")} ${many}`);
	const [active, old, queries] = (await server.run(sizes)).split("\t");
	const folders = `${server.logs}/default`;
	const { execFileSync } = await import("node:child_process");
	const size = (path: string): number => Number(execFileSync("du", ["-sm", path], { encoding: "utf8" }).split("\t")[0]);
	const [insert, arrival] = [inserts.take(), arrivals.take()];
	console.log(
		[
			`${minute.toFixed(1)} min: ${rows} rows`,
			`heap ${heap} MB, buffers ${buffers} MB, rss ${rss} MB`,
			`insert ${insert.half}/${insert.most} ms, to a client ${arrival.half}/${arrival.most} ms, pause ${pause} ms`,
			`parts ${active}+${old}, queries ${queries}, open files ${server.openFiles}, ${resources.join(", ")}`,
			`logs ${size(folders)} MB, data ${size(server.data)} MB`,
		].join("; "),
	);
	return { heap, buffers, rss, arrival: arrival.half };
}

try {
	rmSync(options.folder!, { recursive: true, force: true });
	await server.start();
	await server.run("create stream events (id int64, k int32, v float64, name string)");
	await server.run(
		"create materialized view by_key as select k, count() as c, sum(v) as s from events group by k settings checkpoint_interval=5",
	);
	await server.run("create stream seconds (start datetime64(3), k int32, c uint64)");
	await server.run(
		`create materialized view into_seconds into seconds as
		select window_start as start, k, count() as c from tumble(events, 1s) group by window_start, k settings checkpoint_interval=5`,
	);
	let inWindows = 0;
	let results = 0;
	const others = [
		follow(`select id, '.' from events where id % ${markedEvery} = 0`, ([id]) => {
			arrivals.add(performance.now() - sent.get(Number(id))!);
			sent.delete(Number(id));
		}),
		follow("select window_start, count() from tumble(events, 1s) group by window_start", ([, own]) => {
			inWindows += Number(own);
		}),
		follow("select window_start, name, avg(v), max(id) from hop(events, 1s, 5s) group by window_start, name", () => results++),
		follow("select k, count(), sum(v), max(id) from events group by k emit periodic 2s", () => results++),
		follow("select window_start, count_distinct(id), quantile(0.9)(v) from tumble(events, 5s) group by window_start", () => results++),
		follow("select window_start, k % 10 as g, count() from session(events, 1s, 10s) partition by g group by window_start", () => results++),
	];
	const work = [insertAll(), comeAndGo()];
	const looks: Look[] = [];
	const steps = Number(options.minutes) * 2;
	for (let step = 1; step <= steps; step++) {
		await sleep(30_000);
		looks.push(await look(step / 2, 30));
	}
	isOver = true;
	await Promise.all(work);
	await sleep(4000);
	const known = await count("select count() from table(events)");
	check(known === rows, `${known} rows in the stream after ${rows} were inserted`);
	const inView = await count("select sum(c) from (select k, arg_max(c, _tp_sn) as c from table(by_key) group by k)");
	check(inView === rows, `${inView} rows are counted in the view`);
	const inTarget = await count("select sum(c) from table(seconds)");
	check(inTarget > rows - 6 * rate && inTarget <= rows, `${inTarget} rows are counted in the target of a view`);
	check(inWindows > rows - 6 * rate && inWindows <= rows, `${inWindows} rows are counted in windows, ${results} other results`);
	abort.abort();
	await Promise.all(others);
	const [first, last] = [looks[Math.min(3, looks.length - 1)]!, looks.at(-1)!];
	check(
		last.heap + last.buffers < 1.3 * (first.heap + first.buffers) + 20,
		`memory in use: ${first.heap}+${first.buffers} MB after 2 minutes, ${last.heap}+${last.buffers} MB at the end`,
	);
	check(last.rss < 1.3 * first.rss + 50, `rss: ${first.rss} MB after 2 minutes, ${last.rss} MB at the end`);
	check(
		last.arrival < 2 * first.arrival + 20,
		`an inserted row is with a client after ${first.arrival} ms, and ${last.arrival} ms at the end`,
	);
	console.log(failures === 0 ? "no problems" : `${failures} problems`);
} finally {
	isOver = true;
	abort.abort();
	await server.stop();
}
process.exit(failures === 0 ? 0 : 1);
