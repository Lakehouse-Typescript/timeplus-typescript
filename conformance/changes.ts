/**
 * Rows go into streams one insert after the other while queries over them run, here and on a real server, and what the queries give is
 * compared: `node conformance/changes.ts [seed] [rounds] [--show]`. `PROTON_STREAM_URL` names the server.
 */
import { LocalEngine } from "../src/engine.ts";
import { type LiveQuery, OwnServer, RealServer, type StreamingServer } from "./streaming-servers.ts";

const [seed = 1, rounds = 1] = process.argv
	.slice(2)
	.filter((text) => /^\d+$/.test(text))
	.map(Number);
const shows = process.argv.includes("--show");
const database = `changes_${process.pid}`;

let state = seed;
/** A number below `limit`. */
function random(limit: number): number {
	state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
	return Math.floor((state / 2 ** 32) * limit);
}
const oneOf = <T>(list: readonly T[]): T => list[random(list.length)]!;
const sleep = (time: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, time));

/** So many inserts come before the queries that read old rows. */
const early = 3;

const setups = [
	"create stream vk (k int32, v int32, s string) primary key k settings mode = 'versioned_kv'",
	"create stream vk2 (k string, j int32, v nullable(int32), s low_cardinality(string), t int64) primary key (k, j) settings mode = 'versioned_kv', version_column = 't'",
	"create stream ap (k int32, v int32, s string)",
];

const queries = [
	"select k, v, s, _tp_delta from vk emit changelog",
	"select _tp_delta, s from vk emit changelog",
	"select _tp_delta from vk emit changelog",
	"select v, _tp_delta from vk where v % 2 = 0 emit changelog",
	"select k, j, v, s, t, _tp_delta from vk2 emit changelog",
	"select s, _tp_delta from vk2 emit changelog",
	"select k, v, s, _tp_delta from changelog(vk)",
	"select j, v, _tp_delta from changelog(vk2, true)",
	"select v, _tp_delta from changelog(vk2, false)",
	"select k, v, s, _tp_delta from changelog(ap, k)",
	"select _tp_delta, v, k from changelog(ap, k)",
	"select s, _tp_delta from changelog(ap, k, v, true)",
	"select v, _tp_delta from changelog(ap, s, k)",
	"select k, sum(v), array_sort(group_uniq_array(s)) from changelog(ap, s) group by k emit on update",
	"select a, _tp_delta from (select k + 1 as a, v from vk emit changelog) where v > 20",
	"select k, v, _tp_delta from (select k, v, _tp_delta from changelog(ap, k)) emit changelog",
	"select count() from (select * from changelog(vk)) emit on update",
	"select k, s, _tp_delta from changelog(dedup(ap, k, v), k)",
	"select k, v from dedup(ap, k)",
	"select v, s from dedup(ap, s, k % 3)",
	"select v from dedup(ap, s, 100s, 2)",
	"select k, v, s, _tp_delta from changelog(ap, k) settings default_hash_table = 'hybrid'",
	"select k, v, s, _tp_delta from vk emit changelog settings default_hash_table = 'hybrid'",
	"select k, v, s from vk",
	"select count(), sum(v), max(v) from changelog(ap, k) emit on update",
	"select s, count(), sum(v) from vk group by s emit on update",
];

function rowsOf(count: number, makeRow: () => string): string {
	return Array.from({ length: count }, () => `(${makeRow()})`).join(", ");
}

function insert(_: unknown, index: number): string {
	const count = index < early ? 40 : 1 + random(random(4) === 0 ? 30 : 6);
	const text = () => `'${oneOf(["a", "b", "c", "", "dd"])}'`;
	const number = () => random(8);
	switch (index < early ? index : random(3)) {
		case 0:
			return `insert into vk (k, v, s) values ${rowsOf(count, () => `${number()}, ${random(100)}, ${text()}`)}`;
		case 1:
			return `insert into vk2 (k, j, v, s, t) values ${rowsOf(count, () => `${text()}, ${random(2)}, ${oneOf(["null", `${random(100)}`])}, ${text()}, ${random(12)}`)}`;
		default:
			return `insert into ap (k, v, s) values ${rowsOf(count, () => `${number()}, ${random(100)}, ${text()}`)}`;
	}
}

async function run(server: StreamingServer, inserts: readonly string[], started: readonly string[]): Promise<string[][]> {
	for (const statement of setups) await server.run(statement);
	const live: LiveQuery[] = [];
	const open = (list: readonly string[]): void => {
		for (const query of list) live.push(server.start(query));
	};
	open(started);
	await sleep(1500);
	for (const [i, statement] of inserts.entries()) {
		// Queries that start later read old rows first. The first inserts come at once, as Proton reads old parts in any order.
		if (i === early) {
			await sleep(3000);
			open(
				started.map((query) =>
					query.includes(" settings ") ? `${query}, seek_to = 'earliest'` : `${query} settings seek_to = 'earliest'`,
				),
			);
			await sleep(1500);
		}
		await server.run(statement);
		if (i >= early) await sleep(150);
	}
	await sleep(2500);
	const results = live.map(({ lines }) => lines);
	for (const query of live) await query.stop();
	for (const name of ["vk", "vk2", "ap"]) await server.run(`drop stream ${name}`);
	return results;
}

const real = new RealServer(database);
await new RealServer("default").run(`create database ${database}`);
let [same, different] = [0, 0];
for (let round = 0; round < rounds; round++) {
	const inserts = Array.from({ length: 24 }, insert);
	const own = await OwnServer.create(database, new LocalEngine());
	const [ours, theirs] = await Promise.all([run(own, inserts, queries), run(real, inserts, queries)]);
	for (const [i, lines] of theirs.entries()) {
		const query = `${queries[i % queries.length]}${i >= queries.length ? " (from the start)" : ""}`;
		const isSame = lines.join("\n") === ours[i]!.join("\n");
		if (isSame) same++;
		else different++;
		if (isSame && !shows) continue;
		console.log(`${isSame ? "same" : "DIFFERENT"}: ${query}, ${lines.length} rows`);
		if (isSame) continue;
		const first = lines.findIndex((line, at) => line !== ours[i]![at]);
		const at = first < 0 ? lines.length : first;
		console.log(
			`  row ${at}\n  ours   ${ours[i]!.slice(Math.max(0, at - 1), at + 6).join(" | ")}\n  theirs ${lines.slice(Math.max(0, at - 1), at + 6).join(" | ")}`,
		);
	}
	for (const failure of [...own.failures, ...real.failures].slice(0, 10)) console.log(failure.slice(0, 300));
}
await new RealServer("default").run(`drop database ${database} cascade`);
console.log({ seed, same, different });
process.exit(0);
