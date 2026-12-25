/**
 * Rows per second of aggregations over a stream, here and in a real Proton server (`PROTON_STREAM_URL`):
 *
 *   node --experimental-strip-types --no-warnings bench/streaming.ts [part of a name] [--rows=2000000] [--own]
 *
 * The rows are in the stream already. A query reads them from the first one on, and the time is taken until its last result is there.
 */

import { OwnServer, RealServer, type StreamingServer } from "../conformance/streaming-servers.ts";

interface Case {
	readonly name: string;
	/** Has a column `c` with the number of rows in each group. */
	readonly query: string;
	/** The sum of `c` for each row of the stream; 1 if nothing is said. */
	readonly factor?: number;
}

const cases: readonly Case[] = [
	{
		name: "global, count and sum by a string",
		query: "select k, count() as c, sum(i) from events group by k emit changelog periodic 50ms",
	},
	{ name: "global, count and sum", query: "select count() as c, sum(i) from events emit changelog periodic 50ms" },
	{
		name: "tumble, count and sum by a string",
		query: "select window_start, k, count() as c, sum(i) from tumble(events, 1s) group by window_start, k",
	},
	{
		name: "hop of 3 windows, count by a string",
		query: "select window_start, k, count() as c from hop(events, 1s, 3s) group by window_start, k",
		factor: 3,
	},
	{
		name: "session, count by a string",
		query: "select window_start, k, count() as c from session(events, 1s, 1h) group by window_start, k",
	},
	{
		name: "one window, count by 1M integers",
		query: "select window_start, i, count() as c from tumble(events, 1h) group by window_start, i",
	},
	{
		name: "partition by a string, count",
		query: "select window_start, k, count() as c from tumble(events, 1h) partition by k group by window_start",
	},
	{ name: "one window, count", query: "select window_start, count() as c from tumble(events, 1h) group by window_start" },
	{
		name: "one window, count behind a filter",
		query: "select window_start, count() as c from tumble(events, 1h) where i % 10 < 5 and k like '%1%' group by window_start",
		factor: 0,
	},
];

const options = process.argv.slice(2);
const wanted = options.find((option) => !option.startsWith("--")) ?? "";
const rows = Number(options.find((option) => option.startsWith("--rows="))?.slice(7) ?? 2_000_000);
const database = `s2_bench_${process.pid}`;

/** Ten windows of a second, and behind them a row for each key that closes the last one. */
async function fill(server: StreamingServer): Promise<void> {
	await server.run("create stream events (i int64, k string)");
	const values = "int_hash64(number) % 1000000, concat('device_', to_string(number % 1000))";
	const block = 200_000;
	for (let first = 0; first < rows; first += block) {
		await server.run(
			`insert into events (i, k, _tp_time) select ${values}, to_datetime64('2020-01-01 00:00:00', 3, 'UTC') + ` +
				`to_interval_millisecond(int_div(number * 10000, ${rows})) from numbers(${first}, ${Math.min(block, rows - first)})`,
		);
	}
	await server.run(`insert into events (i, k, _tp_time) select ${values}, '2021-01-01 00:00:00' from numbers(1000)`);
	for (const problem of server.failures) console.error(problem);
}

/** Seconds until the results have all rows in them. */
async function time(server: StreamingServer, { query, factor = 1 }: Case): Promise<number> {
	const sql = `select sum(c) from (${query}) emit on update settings seek_to = 'earliest', max_threads = 1`;
	const start = performance.now();
	const live = server.start(sql);
	const isDone = (): boolean => {
		const { lines } = live;
		return factor === 0 ? lines.length > 0 : Number(lines.at(-1)) >= rows * factor;
	};
	while (!isDone() && performance.now() - start < 60_000) await new Promise((resolve) => setTimeout(resolve, 2));
	const spent = performance.now() - start;
	if (!isDone()) console.error(`No end: ${live.lines.at(-1)} <- ${sql}`);
	await live.stop();
	return spent / 1000;
}

const admin = new RealServer("default");
const servers: [string, StreamingServer][] = [["here", await OwnServer.create(database)]];
if (!options.includes("--own")) {
	await admin.run(`create database ${database}`);
	servers.push(["Proton", new RealServer(database)]);
}
try {
	for (const [, server] of servers) await fill(server);
	for (const one of cases) {
		if (!one.name.includes(wanted)) continue;
		const texts: string[] = [];
		for (const [title, server] of servers) {
			let best = Number.POSITIVE_INFINITY;
			for (let i = 0; i < 3; i++) best = Math.min(best, await time(server, one));
			texts.push(`${title} ${(rows / best / 1e6).toFixed(2)}M rows/s`);
		}
		console.log(`${one.name.padEnd(40)}${texts.join(", ")}`);
	}
} finally {
	if (servers.length > 1) await admin.run(`drop database ${database} cascade`);
}
process.exit(0);
