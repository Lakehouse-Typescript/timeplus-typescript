/**
 * Hybrid tables of queries over streams: which keys leave the memory, and when they are forgotten after `aggregate_state_ttl_sec` or
 * `join_state_ttl_sec`. Each scenario runs with this engine and with a real server at the same time, since both decide by the clock.
 *
 * PROTON_STREAM_URL=http://localhost:3218 node conformance/hybrid-states.ts [--only=<regex>] [--rounds=<n>] [--verbose]
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { LocalEngine } from "../src/engine.ts";
import { DiskFiles } from "../src/storage/disk-files.ts";
import { OwnServer, RealServer, type StreamingServer } from "./streaming-servers.ts";

const { values: options } = parseArgs({
	options: {
		only: { type: "string", default: "" },
		rounds: { type: "string", default: "1" },
		verbose: { type: "boolean", default: false },
	},
});

const sleep = (milliseconds: number): Promise<void> => new Promise((done) => setTimeout(done, milliseconds));
/** Waits for the beginning of a second, so that both servers give rows the same time. */
const nextSecond = (): Promise<void> => sleep(1050 - (Date.now() % 1000));

/** Files are written and put together as often as RocksDB can. */
const often = "kv_options = 'write_buffer_size=65536;level0_file_num_compaction_trigger=1'";
const keys = ["a", "b", "c", "d"];
const few = keys.map((key) => `('${key}', 1)`).join(", ");
const many = (round: number): string => `select concat('f_${round}_', to_string(number)), 1 from numbers(5000)`;

type Scenario = (server: StreamingServer) => Promise<readonly string[]>;

/** The rows of a query about the four keys that are looked at. Those that come together have no order. */
function seen(lines: readonly string[], together = 0): string[] {
	const rows = lines.filter((line) => /^([a-d]\t|error)/.test(line));
	return [...rows.slice(0, together).sort(), ...rows.slice(together)];
}

/** Groups: four keys, and then in turn many others and one of the four. */
const grouped =
	(settings: string, columns = "", emit = "on update"): Scenario =>
	async (server) => {
		await server.run("create stream g (k string, v int64)");
		const query = server.start(
			`select k, count(), sum(v)${columns} from g group by k emit ${emit} settings default_hash_table = 'hybrid', max_threads = 1, ${settings}`,
		);
		await sleep(1500);
		await nextSecond();
		await server.run(`insert into g (k, v) values ${few}`);
		for (let round = 0; round < 6; round++) {
			await nextSecond();
			await server.run(`insert into g (k, v) ${many(round)}`);
			await sleep(400);
			await server.run(`insert into g (k, v) values ('${keys[round % 4]}', 1)`);
			await nextSecond();
		}
		await server.run("insert into g (k, v) values ('z', 1)");
		await sleep(1000);
		await query.stop();
		await server.run("drop stream g");
		return seen(query.lines, 4);
	};

/** Joins: the four keys are on the right side, and the left one looks for them. */
const joined =
	(kind: string, fills: "l" | "r", settings: string): Scenario =>
	async (server) => {
		for (const name of ["l", "r"]) await server.run(`create stream ${name} (k string, v int64)`);
		const query = server.start(
			`select l.k, l.v, r.v from l ${kind} join r on l.k = r.k settings default_hash_join = 'hybrid', max_threads = 1, ${settings}`,
		);
		await sleep(1500);
		await nextSecond();
		await server.run(`insert into r (k, v) values ${few}`);
		for (let round = 0; round < 6; round++) {
			await nextSecond();
			await server.run(`insert into ${fills} (k, v) ${many(round)}`);
			await sleep(400);
			await server.run(`insert into l (k, v) values ('${keys[round % 4]}', ${round})`);
			await nextSecond();
		}
		await server.run("insert into r (k, v) values ('z', 1)");
		await server.run("insert into l (k, v) values ('z', 1)");
		await sleep(1000);
		await query.stop();
		for (const name of ["l", "r"]) await server.run(`drop stream ${name}`);
		return seen(query.lines);
	};

/** A row is taken back whose key can be forgotten. */
const takenBack =
	(settings: string): Scenario =>
	async (server) => {
		await server.run("create stream l (k string, v int64)");
		await server.run("create stream c (k string, v int64) primary key k settings mode = 'changelog_kv'");
		const query = server.start(
			`select l.k, l.v, c.v from l join c on l.k = c.k settings default_hash_join = 'hybrid', max_threads = 1, ${settings}`,
		);
		await sleep(1500);
		await server.run("insert into c (k, v, _tp_delta) values ('a', 1, 1), ('b', 1, 1), ('c', 1, 1), ('d', 1, 1)");
		for (let round = 0; round < 3; round++) {
			await sleep(1200);
			await server.run(`insert into c (k, v, _tp_delta) select k, 1, 1 from (${many(round).replace(", 1 from", " as k from")})`);
		}
		await sleep(1200);
		for (const sql of [
			"insert into l (k, v) values ('d', 1)",
			"insert into c (k, v, _tp_delta) values ('a', 1, -1)",
			"insert into l (k, v) values ('a', 2), ('d', 2)",
		]) {
			await server.run(sql);
			await sleep(500);
		}
		await query.stop();
		for (const name of ["l", "c"]) await server.run(`drop stream ${name}`);
		return seen(query.lines);
	};

/** A view that saves its groups each second, and goes on after a pause. */
const saved =
	(settings: string): Scenario =>
	async (server) => {
		await server.run("create stream s (k string, v int64)");
		await server.run(
			"create materialized view m as select k, count() as c from s group by k emit on update " +
				`settings default_hash_table = 'hybrid', max_threads = 1, checkpoint_interval = 1, ${settings}`,
		);
		await sleep(1000);
		/** Adds the four keys and then others, and gives the rows of the view meanwhile. */
		const watch = async (steps: () => Promise<unknown>): Promise<string[]> => {
			const query = server.start("select k, c from m");
			await sleep(1500);
			await nextSecond();
			await server.run(`insert into s (k, v) values ${few}`);
			await steps();
			await server.run("insert into s (k, v) values ('z', 1)");
			await sleep(1500);
			await query.stop();
			return seen(query.lines, 4);
		};
		const before = await watch(async () => {
			for (let round = 0; round < 6; round++) {
				await nextSecond();
				await server.run(`insert into s (k, v) values ('x${round}', 1), ('${keys[round % 4]}', 1)`);
			}
		});
		await server.run("system pause materialized view m");
		await sleep(4000);
		await server.run("system unpause materialized view m");
		const after = await watch(async () => {});
		await server.run("drop view m");
		await server.run("drop stream s");
		return [...before, "after a pause", ...after];
	};

const scenarios: Readonly<Record<string, Scenario>> = {
	"groups, all in memory": grouped("aggregate_state_ttl_sec = 2"),
	"groups, large files": grouped("max_hot_keys = 2, aggregate_state_ttl_sec = 2"),
	"groups, small files": grouped(`max_hot_keys = 2, aggregate_state_ttl_sec = 2, ${often}`),
	"groups, small files for ever": grouped(`max_hot_keys = 2, ${often}`),
	"groups with changes": grouped(`max_hot_keys = 2, aggregate_state_ttl_sec = 600, ${often}`, ", _tp_delta", "changelog"),
	"forgotten groups with changes": grouped(`max_hot_keys = 2, aggregate_state_ttl_sec = 2, ${often}`, ", _tp_delta", "changelog"),
	"left join": joined("left", "r", `max_hot_keys = 2, join_state_ttl_sec = 2, ${often}`),
	"left join, many on the left": joined("left", "l", `max_hot_keys = 2, join_state_ttl_sec = 2, ${often}`),
	"left join, large files": joined("left", "r", "max_hot_keys = 2, join_state_ttl_sec = 2"),
	"inner join": joined("inner", "r", `max_hot_keys = 100, join_state_ttl_sec = 2, ${often}`),
	"join with the latest row": joined("left latest", "r", `max_hot_keys = 2, join_state_ttl_sec = 2, ${often}`),
	"row taken back": takenBack(`max_hot_keys = 2, ${often}`),
	"forgotten row taken back": takenBack(`max_hot_keys = 2, join_state_ttl_sec = 2, ${often}`),
	"view, few in memory": saved("max_hot_keys = 2, aggregate_state_ttl_sec = 3"),
	"view, all in memory": saved("max_hot_keys = 100, aggregate_state_ttl_sec = 3"),
};

const folder = mkdtempSync(join(tmpdir(), "hybrid-"));
const own = await OwnServer.create("hybrid_states", new LocalEngine({ stateFiles: new DiskFiles(folder) }));
const admin = new RealServer("default");
await admin.run("create database if not exists hybrid_states");
const real = new RealServer("hybrid_states");
let same = 0;
let different = 0;
for (let round = 0; round < Number(options.rounds); round++) {
	for (const [name, scenario] of Object.entries(scenarios)) {
		if (!new RegExp(options.only).test(name)) continue;
		const [ours, theirs] = (await Promise.all([scenario(own), scenario(real)])).map((rows) => rows.join(" | ").replaceAll("\t", " "));
		if (ours === theirs) same++;
		else different++;
		if (ours !== theirs) console.log(`DIFFERENT ${name}\n  own:  ${ours}\n  real: ${theirs}`);
		else if (options.verbose) console.log(`same ${name}\n  ${ours}`);
	}
}
await admin.run("drop database hybrid_states cascade");
rmSync(folder, { recursive: true });
console.log(`${same} same, ${different} different`);
process.exit(different > 0 ? 1 : 0);
