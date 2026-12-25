/**
 * Times of usual queries, here and on a real Proton. Both are servers that run already and are asked over HTTP:
 *
 *     benchmark.ts prepare --here=http://localhost:1111 --there=http://localhost:2222
 *     benchmark.ts run --here=… --there=… --here-pid=12 --there-pid=34 --only=join --out=times.json
 *     benchmark.ts table --out=times.json
 *
 * The ports must be those where queries read what is there and end. Times are medians of three, or of `--rounds`; with the ids of the processes the
 * time of the processor is shown too, which says more on a busy machine. Only with `--out` the times are kept in a file, to which later
 * runs add theirs.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";

const events = "processors_bench_events";
const users = "processors_bench_users";
const ticks = "processors_bench_ticks";
const million = 1_000_000;

/** Rows are made from their numbers, so they are the same everywhere. */
const eventRows = (from: number, rows: number): string => `
SELECT
	to_datetime(1735689600 + int_div(number, 2), 'UTC') AS time,
	int_hash32(number) % 1000 AS site,
	int_hash64(number) % 1000000 AS user,
	['DE', 'FR', 'US', 'IN', 'CN', 'BR', 'JP', 'GB', 'IT', 'ES'][1 + int_hash32(number + 1) % 10] AS country,
	[200, 200, 200, 200, 200, 200, 301, 404, 500, 503][1 + int_hash32(number + 2) % 10] AS status,
	int_hash32(number + 3) % 100000 AS bytes,
	(int_hash32(number + 4) % 1000000) / 100 AS price,
	concat('https://site', to_string(site), '.example.com/path/', to_string(int_hash32(number + 5) % 100000), '?page=', to_string(number % 7)) AS url,
	concat('{"level":"', ['info', 'warn', 'error'][1 + number % 3], '","latency":', to_string(int_hash32(number + 6) % 5000), ',"user":{"id":', to_string(user), ',"tags":["a","b"]}}') AS payload
FROM numbers(${from}, ${rows})`;

const eventColumns =
	"time datetime('UTC'), site uint32, user uint64, country low_cardinality(string), status uint16, bytes uint32, price float64, url string, payload string";
const tables = [
	`CREATE STREAM ${events} (${eventColumns}) ENGINE = MergeTree ORDER BY (site, time)`,
	`CREATE STREAM ${events}_copy (${eventColumns}) ENGINE = MergeTree ORDER BY (site, time)`,
	`CREATE STREAM ${users} (id uint64, name string, plan low_cardinality(string)) ENGINE = MergeTree ORDER BY id`,
	`CREATE STREAM ${ticks} (symbol string, price float64, volume uint32)`,
];

const fill: readonly string[] = [
	...[0, 1, 2, 3, 4].map((part) => `INSERT INTO ${events} ${eventRows(part * million, million)}`),
	`INSERT INTO ${users} SELECT number, concat('user', to_string(number)), ['free', 'pro', 'team'][1 + number % 3] FROM numbers(1000000)`,
	...[0, 1].map(
		(part) =>
			`INSERT INTO ${ticks} (symbol, price, volume, _tp_time) SELECT concat('S', to_string(int_hash32(number) % 200)), (int_hash32(number + 1) % 100000) / 100, int_hash32(number + 2) % 1000, to_datetime64('2025-01-01 00:00:00', 3, 'UTC') + int_div(number, 100) FROM numbers(${part * million}, ${million})`,
	),
];

/** The rows of the queries come in a certain order, so that the answers can be compared. */
const queries: Readonly<Record<string, string>> = {
	"scan: count with a filter": `SELECT count() FROM ${events} WHERE status = 404`,
	"scan: sum and average": `SELECT sum(bytes), round(avg(price), 4) FROM ${events}`,
	"scan: three conditions": `SELECT count(), sum(bytes) FROM ${events} WHERE country = 'DE' AND bytes > 50000 AND status != 200`,
	"scan: one key of the index": `SELECT count(), max(price) FROM ${events} WHERE site = 42`,
	"group: low_cardinality": `SELECT country, count(), round(avg(price), 4) FROM ${events} GROUP BY country ORDER BY country`,
	"group: 1,000 keys, five functions": `SELECT site, count(), sum(bytes), min(price), max(price), round(avg(bytes), 4) FROM ${events} GROUP BY site ORDER BY site`,
	"group: two keys": `SELECT country, status, count() FROM ${events} GROUP BY country, status ORDER BY country, status`,
	"group: 1,000,000 numbers": `SELECT user, count() AS c, sum(bytes) FROM ${events} GROUP BY user ORDER BY c DESC, user LIMIT 10`,
	"group: 5,000,000 texts": `SELECT url, count() AS c FROM ${events} GROUP BY url ORDER BY c DESC, url LIMIT 10`,
	"distinct: uniq": `SELECT uniq(user) FROM ${events}`,
	"distinct: count(distinct)": `SELECT count(distinct user) FROM ${events}`,
	"quantiles by key": `SELECT country, quantile_exact(0.5)(bytes), quantile_exact(0.99)(bytes) FROM ${events} GROUP BY country ORDER BY country`,
	"top: ten by number": `SELECT bytes, user FROM ${events} ORDER BY bytes DESC, user LIMIT 10`,
	"top: ten by text": `SELECT url FROM ${events} ORDER BY url LIMIT 10`,
	"sort: all rows": `SELECT count(), sum(ignore(price)) FROM (SELECT price FROM ${events} ORDER BY price)`,
	"text: LIKE": `SELECT count() FROM ${events} WHERE url LIKE '%/path/777%'`,
	"text: regular expression": `SELECT count() FROM ${events} WHERE match(url, 'path/[0-9]+7[?]page=[35]')`,
	"text: domain and length": `SELECT domain(url) AS d, count(), sum(length(url)) FROM ${events} GROUP BY d ORDER BY d LIMIT 10`,
	"date: by hour": `SELECT to_start_of_hour(time) AS h, count(), sum(bytes) FROM ${events} GROUP BY h ORDER BY h LIMIT 10`,
	"date: parts of a date": `SELECT to_day_of_week(time) AS d, to_hour(time) AS h, count() FROM ${events} GROUP BY d, h ORDER BY d, h`,
	"date: as text": `SELECT format_datetime(time, '%Y-%m-%d') AS d, count() FROM ${events} GROUP BY d ORDER BY d`,
	"join: 1,000,000 rows on the right": `SELECT plan, count(), sum(bytes) FROM ${events} AS e INNER JOIN ${users} AS u ON e.user = u.id GROUP BY plan ORDER BY plan`,
	"join: 1,000 rows on the right": `SELECT plan, count() FROM ${events} AS e INNER JOIN (SELECT * FROM ${users} WHERE id < 1000) AS u ON e.site = u.id GROUP BY plan ORDER BY plan`,
	"in: a subquery": `SELECT count() FROM ${events} WHERE user IN (SELECT id FROM ${users} WHERE plan = 'pro')`,
	"window: row_number": `SELECT count(), sum(n) FROM (SELECT row_number() OVER (PARTITION BY site ORDER BY time, user) AS n FROM ${events})`,
	"window: running sum": `SELECT max(s) FROM (SELECT sum(volume) OVER (PARTITION BY symbol ORDER BY _tp_time, price, volume) AS s FROM table(${ticks}))`,
	"json: a text": `SELECT json_extract_string(payload, 'level') AS l, count() FROM ${events} GROUP BY l ORDER BY l`,
	"json: a nested number": `SELECT sum(json_extract_int(payload, 'user', 'id')), max(json_extract_int(payload, 'latency')) FROM ${events}`,
	"arrays: split and join": `SELECT p, count() FROM (SELECT array_join(split_by_char('/', url)) AS p FROM ${events} WHERE site < 100) GROUP BY p ORDER BY count() DESC, p LIMIT 10`,
	"stream: count and sum": `SELECT count(), sum(volume), max(price) FROM table(${ticks})`,
	"stream: last price by symbol": `SELECT symbol, arg_max(volume, (_tp_time, price, volume)) FROM table(${ticks}) GROUP BY symbol ORDER BY symbol`,
	"stream: windows of a minute": `SELECT window_start, symbol, count(), max(price) FROM tumble(table(${ticks}), 1m) GROUP BY window_start, symbol ORDER BY window_start, symbol LIMIT 10`,
	"insert: 1,000,000 rows": `INSERT INTO ${events}_copy ${eventRows(0, million)}`,
};

const { positionals, values } = parseArgs({
	allowPositionals: true,
	options: {
		here: { type: "string", default: "http://localhost:8123" },
		there: { type: "string", default: "http://localhost:8123" },
		"here-pid": { type: "string", default: "" },
		"there-pid": { type: "string", default: "" },
		only: { type: "string", default: "" },
		rounds: { type: "string", default: "3" },
		out: { type: "string", default: "" },
	},
});

interface Server {
	readonly url: string;
	readonly pid: string;
}

const here: Server = { url: values.here, pid: values["here-pid"] };
const there: Server = { url: values.there, pid: values["there-pid"] };
const authorization = `Basic ${btoa(`${process.env.PROTON_USER ?? "proton"}:${process.env.PROTON_PASSWORD ?? "proton@t+"}`)}`;

async function ask({ url }: Server, sql: string, settings: Record<string, string> = {}): Promise<string> {
	const response = await fetch(`${url}/?${new URLSearchParams(settings)}`, { method: "POST", body: sql, headers: { authorization } });
	const text = await response.text();
	if (!response.ok) throw new Error(`${url}: ${text.trim()}\n${sql}`);
	return text;
}

/** Linux counts the time of a process in steps of so many milliseconds. */
const TICK = 10;

/** Milliseconds that a process has kept a processor busy, on Linux. */
function busyTime({ pid }: Server): number {
	if (pid === "") return Number.NaN;
	const fields = readFileSync(`/proc/${pid}/stat`, "utf8")
		.replace(/^.*\) /s, "")
		.split(" ");
	return (Number(fields[11]) + Number(fields[12])) * TICK;
}

interface Time {
	readonly wall: number;
	readonly busy: number;
}

const middle = (numbers: readonly number[]): number => [...numbers].sort((a, b) => a - b)[numbers.length >> 1]!;
const median = (times: readonly Time[]): Time => ({
	wall: middle(times.map(({ wall }) => wall)),
	busy: middle(times.map(({ busy }) => busy)),
});

async function prepare(): Promise<void> {
	for (const server of [here, there]) {
		for (const name of [events, `${events}_copy`, users, ticks]) await ask(server, `DROP STREAM IF EXISTS ${name}`);
		for (const table of tables) await ask(server, table);
		const start = performance.now();
		for (const insert of fill) await ask(server, insert);
		// rows of a stream come to its table a little later
		while (Number(await ask(server, `SELECT count() FROM table(${ticks})`)) < 2 * million)
			await new Promise((next) => setTimeout(next, 200));
		const filled = performance.now();
		// one part each, so that both read the same and no merge goes on while queries are measured
		for (const name of [events, users, ticks]) await ask(server, `OPTIMIZE STREAM ${name} FINAL`);
		const seconds = [filled - start, performance.now() - filled].map((time) => (time / 1000).toFixed(1));
		console.log(`${server.url}: ${seconds[0]} s to fill the tables, ${seconds[1]} s to merge their parts`);
	}
}

type Times = Record<string, { ours: Time; one: Time; all: Time; same: boolean }>;
const readTimes = (): Times => (values.out !== "" && existsSync(values.out) ? JSON.parse(readFileSync(values.out, "utf8")) : {});

async function run(): Promise<void> {
	const only = new RegExp(values.only);
	const results = readTimes();
	for (const [name, sql] of Object.entries(queries)) {
		if (!only.test(name)) continue;
		const rounds = { ours: [] as Time[], one: [] as Time[], all: [] as Time[] };
		const answers = new Set<string>();
		const measure = async (times: Time[], server: Server, settings: Record<string, string>): Promise<void> => {
			const [busy, start] = [busyTime(server), performance.now()];
			answers.add(await ask(server, sql, settings));
			times.push({ wall: performance.now() - start, busy: busyTime(server) - busy });
		};
		// one after the other in each round, so that other work on the machine slows down all of them
		for (let round = 0; round < Number(values.rounds); round++) {
			await measure(rounds.ours, here, {});
			await measure(rounds.one, there, { max_threads: "1" });
			await measure(rounds.all, there, {});
		}
		results[name] = { ours: median(rounds.ours), one: median(rounds.one), all: median(rounds.all), same: answers.size === 1 };
		if (values.out !== "") writeFileSync(values.out, JSON.stringify(results, null, "\t"));
		show({ [name]: results[name] });
	}
}

/** How many times as long a query takes here: on the clock against one thread and the default, and the same for processor time. */
function ratiosOf({ ours, one, all }: Times[string]): number[] {
	const busy = Math.max(TICK, ours.busy);
	return [ours.wall / one.wall, ours.wall / all.wall, busy / Math.max(TICK, one.busy), busy / Math.max(TICK, all.busy)];
}

const showRatios = (ratios: readonly number[]): string => ratios.map((ratio) => ratio.toFixed(1).padStart(6)).join(" ");

/** Milliseconds and ratios. Processor time is behind the slash. */
function show(times: Times): void {
	const pair = ({ wall, busy }: Time): string => `${wall.toFixed(0)}/${busy.toFixed(0)}`;
	for (const [name, time] of Object.entries(times)) {
		const { ours, one, all, same } = time;
		const numbers = [ours, one, all].map((each) => pair(each).padStart(12));
		console.log(name.padEnd(36), ...numbers, showRatios(ratiosOf(time)), same ? "" : "  other rows");
	}
}

/** The geometric mean of each ratio. */
function showMeans(times: Times): void {
	const all = Object.values(times).map(ratiosOf);
	const means = [0, 1, 2, 3].map((i) => Math.exp(all.reduce((sum, ratios) => sum + Math.log(ratios[i]!), 0) / all.length));
	console.log("geometric mean".padEnd(75), showRatios(means));
}

if (positionals[0] === "prepare") await prepare();
else if (positionals[0] === "run") await run();
else {
	console.log(`${"".padEnd(36)}         here     1 thread      default   wall   wall   busy   busy`);
	const read = readTimes();
	const times = Object.fromEntries(Object.keys(queries).flatMap((name) => (read[name] ? [[name, read[name]]] : [])));
	show(times);
	showMeans(times);
}
