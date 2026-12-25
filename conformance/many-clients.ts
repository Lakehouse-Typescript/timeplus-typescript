/**
 * Many clients at the same time, and clients that do not behave.
 *
 * node conformance/many-clients.ts --folder=/tmp/clients [--program=…] [--port=27200] [--only=live]
 */

import { rmSync } from "node:fs";
import { connect, type Socket } from "node:net";
import { parseArgs } from "node:util";
import { ServerProcess, sleep } from "./server-process.ts";

const { values: options } = parseArgs({
	options: {
		folder: { type: "string", default: "/tmp/clients" },
		program: { type: "string" },
		port: { type: "string", default: "27200" },
		only: { type: "string", default: "" },
		rows: { type: "string", default: "10000000" },
	},
});
const isReal = options.program !== undefined && !options.program.endsWith("js");
const server = new ServerProcess({
	folder: options.folder!,
	port: Number(options.port),
	program: options.program,
	isWatched: !isReal,
	nodeOptions: ["--expose-gc", ...(process.env.NODE_ARGS?.split(" ") ?? [])],
});

let failures = 0;
function check(isGood: boolean, what: string): void {
	if (!isGood) failures++;
	console.log(`${isGood ? "ok  " : "BAD "} ${what}`);
}

const part = (sorted: readonly number[], share: number): number =>
	sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * share))] ?? 0;
function spread(times: number[]): string {
	times.sort((a, b) => a - b);
	return `half in ${part(times, 0.5).toFixed(1)} ms, 99% in ${part(times, 0.99).toFixed(1)} ms, all in ${part(times, 1).toFixed(1)} ms`;
}

/** Memory of the process in MB, as the system sees it. */
const memory = async (): Promise<number> => {
	const { execFileSync } = await import("node:child_process");
	return Math.round(Number(execFileSync("ps", ["-o", "rss=", "-p", String(server.pid)])) / 1024);
};

async function until(ask: () => Promise<boolean>, patience = 10_000): Promise<boolean> {
	for (const end = performance.now() + patience; performance.now() < end; await sleep(50)) if (await ask()) return true;
	return false;
}

const count = async (sql: string): Promise<number> => Number(await server.run(sql));
/** Queries that run, without the one that asks. */
const running = (): Promise<number> => count("select count() from system.processes where query not like '%system.processes%'");

/** A request over a connection of its own whose answer nobody reads before `resume` is called. */
function openRaw(sql: string, id = ""): Socket {
	const socket = connect(Number(options.port), "127.0.0.1");
	socket.on("error", () => {});
	socket.pause();
	const head = [
		`POST /?query_id=${id}&default_format=TabSeparated HTTP/1.1`,
		"Host: localhost",
		`Authorization: Basic ${btoa("proton:proton@t+")}`,
		`Content-Length: ${Buffer.byteLength(sql)}`,
	];
	socket.write(`${head.join("\r\n")}\r\n\r\n${sql}`);
	return socket;
}

const works = {
	async live(): Promise<void> {
		await server.run("create stream live (id int64, k int32, sent int64)");
		const abort = new AbortController();
		const kinds = [
			"select id, sent from live",
			"select id, sent from live where k = 3",
			"select k, count(), sum(id) from live group by k emit periodic 1s",
			"select window_start, count() from tumble(live, 1s) group by window_start",
			"select count() from live",
		];
		const got: { next: number; wrong: number; rows: number }[] = [];
		const delays: number[] = [];
		const follow = async (sql: string, isWhole: boolean): Promise<void> => {
			const state = { next: 1, wrong: 0, rows: 0 };
			if (isWhole) got.push(state);
			const response = await server.request(sql, {}, abort.signal);
			const decoder = new TextDecoder();
			let rest = "";
			try {
				for await (const bytes of response.body!) {
					const lines = (rest + decoder.decode(bytes, { stream: true })).split("\n");
					rest = lines.pop()!;
					if (!isWhole) continue;
					for (const line of lines) {
						if (line === "") continue;
						const [id, sent] = line.split("\t").map(Number) as [number, number];
						if (id !== state.next) state.wrong++;
						state.next = id + 1;
						state.rows++;
						delays.push(Date.now() - sent);
					}
				}
			} catch (error) {
				if (!abort.signal.aborted) check(false, `${sql}: ${error}`);
			}
		};
		const queries = Array.from({ length: 200 }, (_, i) => follow(kinds[i % kinds.length]!, i % kinds.length === 0));
		check(await until(async () => (await running()) === 200), "200 live queries run");
		const before = await memory();
		let id = 1;
		const begin = performance.now();
		// One after the other, so that the order is known.
		while (performance.now() - begin < 20_000) {
			const rows = Array.from({ length: 20 }, () => `(${id}, ${id++ % 10}, ${Date.now()})`);
			await server.run(`insert into live (id, k, sent) values ${rows.join(", ")}`);
			await sleep(10);
		}
		const seconds = (performance.now() - begin) / 1000;
		// The last row of each only comes with its end of line.
		await server.run(`insert into live (id, k, sent) values (${id}, 0, 0)`);
		await until(async () => got.every(({ rows }) => rows >= id - 1));
		check(
			got.every(({ rows, wrong }) => rows >= id - 1 && wrong === 0),
			`${got.length} of them give all ${id - 1} rows in order (${Math.round((id - 1) / seconds)} rows/s to 200 queries)`,
		);
		console.log(`     from the insert to the client: ${spread(delays)}; memory ${before} MB, then ${await memory()} MB`);
		abort.abort();
		await Promise.all(queries);
		check(await until(async () => (await running()) === 0), "no query is left once the clients are gone");
	},

	async inserts(): Promise<void> {
		await server.run("create stream many (id int64, v string)");
		const times: number[] = [];
		const [clients, each, size] = [50, 60, 100];
		const begin = performance.now();
		await Promise.all(
			Array.from({ length: clients }, async (_, client) => {
				for (let i = 0; i < each; i++) {
					const first = (client * each + i) * size;
					const rows = Array.from({ length: size }, (_, row) => `(${first + row}, 'value ${row}')`);
					const start = performance.now();
					await server.run(`insert into many (id, v) values ${rows.join(", ")}`);
					times.push(performance.now() - start);
				}
			}),
		);
		const seconds = (performance.now() - begin) / 1000;
		const all = clients * each * size;
		await until(async () => (await count("select count() from table(many)")) >= all);
		check((await server.run("select count(), count_distinct(id) from table(many)")) === `${all}\t${all}`, `50 clients insert ${all} rows`);
		console.log(`     ${Math.round(all / seconds)} rows/s, ${Math.round((clients * each) / seconds)} inserts/s: ${spread(times)}`);
	},

	async lazy(): Promise<void> {
		await server.run("create stream wide (id int64, text string)");
		const sockets = [openRaw("select id, text from wide"), openRaw("select id, text from wide")];
		await until(async () => (await running()) === 2);
		const before = await memory();
		const most = 400;
		let largest = 0;
		for (let i = 0; i < most; i++) {
			// 1 MB each
			await server.run(`insert into wide (id, text) select number + ${i * 1000}, repeat('${i % 10}', 1000) from numbers(1000)`);
			if (i % 20 === 0) largest = Math.max(largest, await memory());
		}
		check(largest - before < 400, `memory while two clients do not read ${most} MB: ${before} MB, then up to ${largest} MB`);
		sockets[1]!.destroy();
		const state = { rows: 0, text: "" };
		sockets[0]!.on("data", (bytes) => {
			state.text = (state.text + bytes.toString("latin1")).slice(-3000);
			for (const byte of bytes) if (byte === 9) state.rows++;
		});
		sockets[0]!.resume();
		const all = most * 1000;
		await until(async () => state.rows >= all, 60_000);
		check(
			state.rows === all,
			`the client gets all ${all} rows when it reads at last (${state.rows})${state.rows === all ? "" : state.text.slice(-300)}`,
		);
		sockets[0]!.destroy();
		check(await until(async () => (await running()) === 0), "no query is left");
	},

	async vanish(): Promise<void> {
		await server.run("create stream gone (id int64, text string)");
		const files = isReal ? 0 : server.openFiles;
		for (let i = 0; i < 5; i++) {
			const sockets = Array.from({ length: 40 }, (_, n) =>
				openRaw(
					[
						"select * from gone",
						"select count() from gone emit periodic 100ms",
						"select sleep(3)",
						"select max(sip_hash64(number)) from numbers(2000000)",
						"insert into gone (id, text) values (1, 'a'), (2,",
					][n % 5]!,
				),
			);
			await sleep(200 + i * 100);
			for (const [n, socket] of sockets.entries()) n % 2 === 0 ? socket.destroy() : socket.resetAndDestroy();
		}
		// As in Proton, a query with an end goes on if the client has only said that it has nothing more to say.
		const left = "select query, count(), max(elapsed) from system.processes where query not like '%system.processes%' group by query";
		check(
			await until(async () => (await running()) === 0, 30_000),
			`no query is left after 200 clients have vanished ${await server.run(left)}`,
		);
		if (!isReal) check(await until(async () => server.openFiles <= files + 5), `open files: ${files}, then ${server.openFiles}`);
	},

	async kill(): Promise<void> {
		await server.run("create stream killed (id int64)");
		const codes: Promise<number>[] = [];
		const long = [
			"select * from killed",
			"select max(sip_hash64(number)) from numbers(100000000000)",
			"select sleep(3) from numbers(100) settings max_block_size=1",
		];
		for (let i = 0; i < 30; i++) codes.push(server.query(long[i % long.length]!, { query_id: `kill-${i}` }).then(({ code }) => code));
		check(await until(async () => (await running()) === 30), "30 queries run");
		const begin = performance.now();
		const text = await server.run("kill query where query_id like 'kill-%' sync");
		const all = await Promise.all(codes);
		const wrong = long.filter((_, i) => all.some((code, n) => n % long.length === i && code !== 394));
		const milliseconds = Math.round(performance.now() - begin);
		check(
			all.every((code) => code === 394),
			`KILL QUERY ends ${text.split("\n").length} queries in ${milliseconds} ms (${[...new Set(all)]}) ${wrong}`,
		);
		check((await running()) === 0, "no query is left");
	},

	/** How long others have to wait while something heavy runs. */
	async pauses(): Promise<void> {
		const rows = Number(options.rows);
		const small = Math.round(rows / 10);
		await server.run("create stream big (id int64, k int64, t string) engine=MergeTree order by id");
		await server.run(`insert into big select number, sip_hash64(number) % 1000000, to_string(number % 1000) from numbers(${small})`);
		await server.run("create stream state (id int64, k int64)");
		const heavy: Record<string, string> = {
			"sort of all rows": `select number from numbers(${rows}) order by sip_hash64(number) limit 1 offset ${rows - 10}`,
			"sort by two columns": `select number from numbers(${small}) order by to_string(number % 1000), number desc limit 1 offset ${small - 10}`,
			"group by many keys": `select k, count() from (select sip_hash64(number) % ${small} as k from numbers(${rows})) group by k order by k limit 1`,
			"group by strings": `select k, count() from (select to_string(sip_hash64(number) % ${small}) as k from numbers(${rows})) group by k limit 1`,
			"join with many rows": `select count() from numbers(${rows}) as a join (select number * 3 as number from numbers(${small})) as b on a.number = b.number`,
			distinct: `select count() from (select distinct sip_hash64(number) % ${small} from numbers(${rows}))`,
			"exact unique count": `select count_distinct(sip_hash64(number)) from numbers(${rows})`,
			"array of all rows": `select length(group_array(number)) from numbers(${rows})`,
			"window function": `select max(s) from (select sum(number) over (order by number) as s from numbers(${small}))`,
			"merge of parts": "optimize stream big final",
			"insert of many rows": `insert into big select number, sip_hash64(number) % 1000000, to_string(number % 1000) from numbers(${small * 2})`,
			"merge of two parts": "optimize stream big final",
			"change of all rows": "alter stream big update t = concat(t, 'x') where 1 settings mutations_sync=1",
		};
		for (const [name, sql] of Object.entries(heavy)) await measure(name, () => server.query(sql, { max_memory_usage: "0" }));
		await server.run(
			"create materialized view counts as select k, count(), max(id) from state group by k emit periodic 2s settings checkpoint_interval=2",
		);
		await measure("filling a state and its checkpoints", async () => {
			for (let i = 0; i < 10; i++) {
				await server.run(`insert into state (id, k) select number, number + ${(i * small) / 10} from numbers(${small / 10})`);
			}
			await sleep(12_000);
			return { code: 0, text: "" };
		});
	},
};

/** Asks small questions while something runs, and tells how long the answers took. */
async function measure(name: string, run: () => Promise<{ code: number; text: string }>): Promise<void> {
	const times: number[] = [];
	let isOver = false;
	const begin = Date.now();
	const ask = async (): Promise<void> => {
		while (!isOver) {
			const start = performance.now();
			await server.run("select 1");
			times.push(performance.now() - start);
			await sleep(5);
		}
	};
	const asking = ask();
	const { code, text } = await run();
	const seconds = (Date.now() - begin) / 1000;
	isOver = true;
	await asking;
	if (!isReal) await sleep(1100);
	const usage = isReal ? [] : server.usage.filter(({ time }) => time > begin);
	const [pause, work] = [Math.max(0, ...usage.map(({ pause }) => pause)), Math.max(0, ...usage.map(({ work }) => work))];
	check(
		code === 0 && (isReal ? Math.max(...times) : work) < 100,
		`${name}: ${seconds.toFixed(1)} s, longest pause ${pause} ms (${work} ms of work); others: ${spread(times)} ${code === 0 ? "" : text.slice(0, 200)}`,
	);
}

try {
	rmSync(options.folder!, { recursive: true, force: true });
	await server.start();
	for (const [name, work] of Object.entries(works)) {
		if (!name.startsWith(options.only!)) continue;
		console.log(name);
		await work();
	}
	console.log(failures === 0 ? "no problems" : `${failures} problems`);
} finally {
	await server.stop();
}
