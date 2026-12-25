/**
 * Kills a server at random moments while clients write, starts it again, and checks what is there.
 *
 * node conformance/crashes.ts --folder=/tmp/crashes [--program=…] [--kills=50] [--seed=1] [--port=27000] [--clients=6] [--keep]
 * With `--program=/usr/local/bin/proton` a real Proton is killed.
 */

import { existsSync, rmSync } from "node:fs";
import { parseArgs } from "node:util";
import { Random } from "./random-queries.ts";
import { ServerProcess, sleep } from "./server-process.ts";

const { values: options } = parseArgs({
	options: {
		folder: { type: "string", default: "/tmp/crashes" },
		program: { type: "string" },
		kills: { type: "string", default: "50" },
		seed: { type: "string", default: "1" },
		port: { type: "string", default: "27000" },
		clients: { type: "string", default: "6" },
		keep: { type: "boolean", default: false },
	},
});
const random = new Random(Number(options.seed));
const server = new ServerProcess({ folder: options.folder!, port: Number(options.port), program: options.program });

const problems = new Map<string, string[]>();
let round = 0;

function complain(kind: string, text: string): void {
	const texts = problems.get(kind) ?? [];
	problems.set(kind, texts);
	if (texts.length < 20) console.log(`  !! ${kind}: ${text}`);
	texts.push(`round ${round}: ${text}`);
}

const rowsOf = (text: string): string[][] => (text === "" ? [] : text.split("\n").map((line) => line.split("\t")));
const some = (list: Iterable<unknown>): string => [...list].slice(0, 8).join(" ");

/** Asks until an answer is good, or for some time. Gives the last answer. */
async function until<Value>(ask: () => Promise<Value>, isGood: (value: Value) => boolean, patience = 20_000): Promise<Value> {
	const end = performance.now() + patience;
	for (;;) {
		const value = await ask();
		if (isGood(value) || performance.now() > end) return value;
		await sleep(150);
	}
}

/** What was sent to a table, and what of it the server has confirmed. */
class Sent {
	readonly confirmed = new Set<number>();
	/** Inserts whose connection broke before there was an answer. */
	unclear: number[][] = [];

	add(ids: number[], code: number): void {
		if (code === 0) for (const id of ids) this.confirmed.add(id);
		else this.unclear.push(ids);
	}

	/** Compares with the rows that are there. Inserts that were unclear are decided by that. */
	check(what: string, found: readonly number[], wholeInserts: boolean): void {
		const there = new Set(found);
		if (there.size !== found.length) {
			const seen = new Set<number>();
			const twice = found.filter((id) => seen.size === seen.add(id).size);
			complain(`${what} doubled rows`, `${found.length - there.size}: ${some(twice)}`);
		}
		const lost = [...this.confirmed].filter((id) => !there.has(id));
		if (lost.length > 0) complain(`${what} lost rows`, `${lost.length} of ${this.confirmed.size}: ${some(lost)}`);
		for (const ids of this.unclear) {
			const some = ids.filter((id) => there.has(id));
			if (wholeInserts && some.length > 0 && some.length < ids.length)
				complain(`${what} part of an insert`, `${some.length} of ${ids.length}`);
			for (const id of some) this.confirmed.add(id);
		}
		this.unclear = [];
		const strange = found.filter((id) => !this.confirmed.has(id));
		if (strange.length > 0) complain(`${what} rows from nowhere`, `${strange.length}: ${some(strange)}`);
	}
}

/** The newest value of each key of a stream with a primary key. */
class SentKeys {
	readonly newest = new Map<number, number>();
	unclear = new Map<number, number>();

	add(key: number, value: number, code: number): void {
		if (code !== 0) this.unclear.set(key, value);
		else {
			this.newest.set(key, value);
			this.unclear.delete(key);
		}
	}

	check(what: string, found: readonly (readonly [number, number])[]): void {
		const there = new Map(found);
		if (there.size !== found.length) complain(`${what} keys that are there twice`, `${found.length - there.size}`);
		for (const key of new Set([...this.newest.keys(), ...this.unclear.keys()])) {
			const value = there.get(key);
			const [wanted, other] = [this.newest.get(key), this.unclear.get(key)];
			if (value === wanted || (value !== undefined && value === other)) continue;
			complain(`${what} wrong value`, `key ${key} has ${value}, wanted ${wanted}${other === undefined ? "" : ` or ${other}`}`);
		}
		this.newest.clear();
		for (const [key, value] of there) this.newest.set(key, value);
		this.unclear.clear();
	}
}

const sent = { ap: new Sent(), sh: new Sent(), mt: new Sent(), vk: new Sent() };
const keys = { vk: new SentKeys(), ck: new SentKeys() };
/** Streams that come and go: their columns, or undefined for those that are not there. `unclear` if the last statement may have been carried out. */
const changing = new Map<string, { columns: number | undefined; unclear: boolean }>();
let nextId = 1;
let nextStream = 0;
let isLoading = false;

const setup = [
	"create stream ap (id int64, k int32, v int64) settings flush_threshold_ms=300",
	"create stream sh (id int64, k int32, v int64) settings shards=3",
	"create stream vk (k int32, v int64) primary key k settings mode='versioned_kv', flush_threshold_ms=500",
	"create stream ck (k int32, v int64) primary key k settings mode='changelog_kv', flush_threshold_ms=500",
	"create stream mt (id int64, k int32, v int64) engine=MergeTree order by id",
	"create stream dim (k int32, name string) primary key k settings mode='versioned_kv'",
	"insert into dim (k, name) select number, 'n' || to_string(number) from numbers(100)",
	"create stream tgt (id int64, w int64)",
	"create materialized view mv_agg as select k % 4 as g, count() as n, sum(id) as s from ap group by g emit periodic 500ms settings checkpoint_interval=1",
	"create materialized view mv_win as select window_start as w, count() as n, sum(id) as s from tumble(ap, 1s) group by window_start settings checkpoint_interval=1",
	"create materialized view mv_tgt into tgt as select id, v * 2 as w from ap settings checkpoint_interval=1",
	"create materialized view mv_join as select ap.id as id, dim.name as name from ap join dim on ap.k = dim.k settings checkpoint_interval=1",
];

/** Writes rows until the server is gone. */
async function write(client: number): Promise<void> {
	let own = 0;
	while (isLoading) {
		const table = random.pick(["ap", "ap", "sh", "mt", "vk", "ck"] as const);
		if (table === "ck" || table === "vk") {
			// Each client has keys of its own, so that it is clear which value is the last one.
			const key = client + Number(options.clients) * (own++ % 20);
			const value = nextId++;
			let rows = `(${key}, ${value})`;
			let columns = "k, v";
			if (table === "ck") {
				const old = keys.ck.newest.get(key);
				rows = `${old === undefined ? "" : `(${key}, ${old}, -1), `}(${key}, ${value}, 1)`;
				columns += ", _tp_delta";
			}
			const { code } = await server.query(`insert into ${table} (${columns}) values ${rows}`);
			keys[table].add(key, value, code);
			if (table === "vk") sent.vk.add([value], code);
			if (code !== 0) return;
		} else {
			const ids = Array.from({ length: random.pick([1, 1, 3, 20, 300]) }, () => nextId++);
			const rows = ids.map((id) => `(${id}, ${id % 100}, ${id * 3})`).join(", ");
			const { code, text } = await server.query(`insert into ${table} (id, k, v) values ${rows}`);
			sent[table].add(ids, code);
			if (code > 0) complain("insert failed", text);
			if (code !== 0) return;
		}
		if (random.once(10)) await sleep(random.below(30));
	}
}

/** Creates, changes and drops streams until the server is gone. */
async function change(): Promise<void> {
	while (isLoading) {
		const i = nextStream++;
		const names = [...changing].filter(([, { columns }]) => columns !== undefined).map(([name]) => name);
		const kind = names.length < 4 ? "create" : random.pick(["create", "alter", "drop", "drop", "rename"]);
		const name = kind === "create" ? `d${i}` : random.pick(names);
		const columns = changing.get(name)?.columns ?? 1;
		const other = `d${i}`;
		const sql = {
			create: `create stream ${name} (c1 int32)${random.pick(["", " settings shards=2", " primary key c1 settings mode='versioned_kv'"])}`,
			alter: `alter stream ${name} add column c${columns + 1} string`,
			drop: `drop stream ${name}`,
			rename: `rename stream ${name} to ${other}`,
		}[kind]!;
		const { code, text } = await server.query(sql);
		if (code > 0) complain("statement failed", `${sql}: ${text}`);
		const unclear = code !== 0;
		if (kind === "create") changing.set(name, { columns: 1, unclear });
		if (kind === "alter") changing.set(name, { columns: unclear ? columns : columns + 1, unclear });
		if (kind === "drop") changing.set(name, { columns: unclear ? columns : undefined, unclear });
		if (kind === "rename") {
			changing.set(name, { columns: unclear ? columns : undefined, unclear });
			changing.set(other, { columns: unclear ? undefined : columns, unclear });
		}
		if (unclear) return;
		await sleep(20 + random.below(180));
	}
}

async function numbers(sql: string): Promise<number[]> {
	return rowsOf(await server.run(sql)).map(([id]) => Number(id));
}

/** Compares the log of a stream with one shard, up to a row that is written now. */
async function checkLog(table: "ap" | "vk", value: string): Promise<number> {
	const mark = nextId++;
	const row =
		table === "ap" ? `insert into ap (id, k, v) values (${mark}, ${mark % 100}, 0)` : `insert into vk (k, v) values (-1, ${mark})`;
	await server.run(row);
	sent[table].confirmed.add(mark);
	if (table === "vk") keys.vk.newest.set(-1, mark);
	const ids: number[] = [];
	let last = 0;
	let isInOrder = true;
	const sql = `select ${value}, _tp_sn from ${table} settings seek_to='earliest', enable_backfill_from_historical_store=0`;
	await server.follow(
		sql,
		(line) => {
			const [id, sn] = line.split("\t").map(Number) as [number, number];
			if (sn < last || sn > last + 1) isInOrder = false;
			last = sn;
			ids.push(id);
			return id !== mark;
		},
		10_000,
	);
	if (!isInOrder) complain(`log of ${table}: numbers with gaps`, `last ${last}`);
	if (ids.at(-1) !== mark) complain(`log of ${table}: the newest row does not come`, `last ${ids.at(-1)}, wanted ${mark}`);
	sent[table].check(`log of ${table}`, ids, true);
	return last;
}

async function checkTable(table: "ap" | "sh" | "mt"): Promise<number[]> {
	const { confirmed } = sent[table];
	const ids = await until(
		() => numbers(`select id from ${table === "mt" ? "mt" : `table(${table})`}`),
		({ length }) => length >= confirmed.size,
	);
	sent[table].check(`parts of ${table}`, ids, table !== "sh");
	return ids;
}

async function checkKeys(table: "vk" | "ck"): Promise<void> {
	const read = async (): Promise<[number, number][]> =>
		rowsOf(await server.run(`select k, v from table(${table})`)).map(([k, v]) => [Number(k), Number(v)]);
	const { newest, unclear } = keys[table];
	const isGood = (rows: [number, number][]): boolean => {
		const there = new Map(rows);
		return [...newest].every(([key, value]) => there.get(key) === value || there.get(key) === unclear.get(key));
	};
	keys[table].check(`keys of ${table}`, await until(read, isGood));
}

/** How often the rows of a view were there after the round before. Those came before its last checkpoint. */
const settled = new Map<string, Map<string, number>>();
/** Rows that views have written twice since their queries went on from a checkpoint before them, as they do in Proton. */
let doubled = 0;

/** What says which row is which. */
const rowsOfViews = {
	mv_tgt: "select id from table(tgt)",
	mv_join: "select id from table(mv_join)",
	mv_win: "select w from table(mv_win)",
};

function countRows(rows: readonly string[]): Map<string, number> {
	const counts = new Map<string, number>();
	for (const row of rows) counts.set(row, (counts.get(row) ?? 0) + 1);
	return counts;
}

/** Counts how often each row of a view is there. The rows of the round before must be there as often as they were. */
function checkOld(name: string, found: readonly string[]): Map<string, number> {
	const there = countRows(found);
	const before = settled.get(name) ?? new Map();
	const wrong = [...before].filter(([key, count]) => there.get(key) !== count);
	if (wrong.length > 0) complain(`${name} other old rows`, `${wrong.length}: ${some(wrong)}`);
	doubled += found.length - there.size;
	return there;
}

/** Compares the rows of views with those of the stream that they read. */
async function checkViews(ids: readonly number[]): Promise<void> {
	const wanted = new Set(ids);
	for (const name of ["mv_tgt", "mv_join"] as const) {
		const found = await until(
			async () => rowsOf(await server.run(rowsOfViews[name])).map(([id]) => id!),
			(rows) => new Set(rows).size >= wanted.size,
		);
		const there = checkOld(name, found);
		const lost = [...wanted].filter((id) => !there.has(String(id)));
		if (lost.length > 0) complain(`${name} lost rows`, `${lost.length} of ${wanted.size}: ${some(lost)}`);
	}

	const total = await server.run("select k % 4 as g, count(), sum(id) from table(ap) group by g order by g");
	const latest = "select g, arg_max(n, _tp_sn), arg_max(s, _tp_sn) from table(mv_agg) group by g order by g";
	const sums = await until(
		() => server.run(latest),
		(text) => text === total,
	);
	if (sums !== total) complain("mv_agg wrong sums", `${sums.replaceAll("\n", "; ")}, wanted ${total.replaceAll("\n", "; ")}`);

	const windows = rowsOf(await server.run("select w, n, s from table(mv_win) order by w"));
	const all = new Map(
		rowsOf(await server.run("select window_start, count(), sum(id) from tumble(table(ap), 1s) group by window_start")).map(
			([start, ...rest]) => [start!, rest.join(" ")],
		),
	);
	const last = windows.at(-1)?.[0] ?? "";
	const starts = checkOld(
		"mv_win",
		windows.map(([start]) => start!),
	);
	const wrong = windows.filter(([start, ...rest]) => all.get(start!) !== rest.join(" "));
	if (wrong.length > 0) {
		const [start, ...rest] = wrong[0]!;
		complain("mv_win wrong windows", `${wrong.length} of ${windows.length}: ${start} ${rest.join(" ")}, wanted ${all.get(start!)}`);
	}
	const lost = [...all.keys()].filter((start) => start < last && !starts.has(start));
	if (lost.length > 0) complain("mv_win lost windows", `${lost.length} of ${all.size}: ${some(lost)}`);
}

async function checkChanging(): Promise<void> {
	const text = await server.run(
		"select table, count() from system.columns where database = 'default' and table like 'd%' and name like 'c%' group by table",
	);
	const there = new Map(rowsOf(text).map(([name, count]) => [name!, Number(count)]));
	there.delete("dim");
	for (const [name, { columns, unclear }] of changing) {
		const found = there.get(name);
		if (found !== columns && !unclear) complain("statement without effect", `${name} has ${found} columns, wanted ${columns}`);
		changing.set(name, { columns: found, unclear: false });
		there.delete(name);
		if (found === undefined) continue;
		const { code, text } = await server.query(`select count() from table(${name})`);
		if (code !== 0) complain("stream cannot be read", `${name}: ${text}`);
	}
	if (there.size > 0) complain("streams from nowhere", some(there.keys()));
}

async function check(): Promise<string> {
	const sn = await checkLog("ap", "id");
	await checkLog("vk", "v");
	const ids = await checkTable("ap");
	await checkTable("sh");
	await checkTable("mt");
	await checkKeys("vk");
	await checkKeys("ck");
	await checkViews(ids);
	await checkChanging();
	// Time for a checkpoint. After that nothing may change any more.
	await sleep(1500);
	for (const [name, sql] of Object.entries(rowsOfViews)) settled.set(name, countRows(rowsOf(await server.run(sql)).map(([key]) => key!)));
	return `${ids.length} rows and ${sn} records in ap`;
}

async function main(): Promise<void> {
	if (!options.keep && existsSync(server.folder)) rmSync(server.folder, { recursive: true });
	const starts = [await server.start()];
	for (const sql of setup) await server.run(sql);
	await sleep(1500);
	const kills = Number(options.kills);
	let counted = 0;
	for (round = 1; counted < kills; round++) {
		isLoading = true;
		const clients = Array.from({ length: Number(options.clients) }, (_, i) => write(i));
		clients.push(change());
		await sleep(200 + random.below(3300));
		const signal = random.once(10) ? "SIGTERM" : "SIGKILL";
		await server.stop(signal);
		isLoading = false;
		await Promise.all(clients);
		if (signal === "SIGKILL") counted++;
		// Some die again while they start.
		let early = 0;
		while (random.once(4) && counted < kills) {
			server.spawn();
			await sleep(random.below(1500));
			await server.stop("SIGKILL");
			counted++;
			early++;
		}
		try {
			starts.push(await server.start());
		} catch (error) {
			complain("does not start", String(error).slice(0, 3000));
			break;
		}
		const begin = performance.now();
		const result = await check();
		const time = Math.round(performance.now() - begin);
		console.log(
			`round ${round}: ${signal}, ${early} early, starts in ${starts.at(-1)} ms, checked in ${time} ms, ${result}, ${counted} kills`,
		);
	}
	await server.stop(problems.size > 0 ? "SIGKILL" : "SIGTERM");
	console.log(`${doubled} rows of views were written again after a checkpoint, summed over all rounds`);
	console.log(`${counted} kills, slowest start ${Math.max(...starts)} ms`);
	for (const [kind, texts] of problems) console.log(`${String(texts.length).padStart(4)} ${kind}: ${texts[0]}`);
	if (problems.size === 0) console.log("no problems");
}

try {
	await main();
} finally {
	await server.stop("SIGKILL");
}
