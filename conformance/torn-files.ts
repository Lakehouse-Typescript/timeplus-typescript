/**
 * Damages files of a server that has ended, starts it again and tells what is left.
 *
 * node conformance/torn-files.ts --folder=/tmp/torn [--program=…] [--seed=1] [--port=27100] [--times=3] [--only=log]
 * With `--wait=11` most rows are older than the last `committed_sn.txt`, which is not written more often.
 * With `--program=/usr/local/bin/proton` it is a real Proton, to compare the answers.
 */

import { cpSync, existsSync, readdirSync, readFileSync, rmSync, statSync, truncateSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { parseArgs } from "node:util";
import { Random } from "./random-queries.ts";
import { ServerProcess, sleep } from "./server-process.ts";

const { values: options } = parseArgs({
	options: {
		folder: { type: "string", default: "/tmp/torn" },
		program: { type: "string" },
		seed: { type: "string", default: "1" },
		port: { type: "string", default: "27100" },
		times: { type: "string", default: "3" },
		only: { type: "string", default: "" },
		wait: { type: "string", default: "0" },
	},
});
const random = new Random(Number(options.seed));
const server = new ServerProcess({ folder: join(options.folder!, "server"), port: Number(options.port), program: options.program });
const saved = join(options.folder!, "saved");
const uuids = new Map<string, string>();

/** All files below a folder. */
function filesOf(folder: string): string[] {
	if (!existsSync(folder)) return [];
	return readdirSync(folder, { recursive: true, withFileTypes: true })
		.filter((entry) => entry.isFile())
		.map((entry) => join(entry.parentPath, entry.name))
		.sort();
}

/** Ways to damage a file. */
const damages: Readonly<Record<string, (path: string) => string>> = {
	cut: (path) => {
		const { size } = statSync(path);
		const left = random.below(size);
		truncateSync(path, left);
		return `cut from ${size} to ${left}`;
	},
	"cut last bytes": (path) => {
		const { size } = statSync(path);
		const gone = 1 + random.below(Math.min(size, 60));
		truncateSync(path, size - gone);
		return `cut the last ${gone} of ${size}`;
	},
	empty: (path) => {
		truncateSync(path, 0);
		return "empty";
	},
	zeros: (path) => {
		const count = 1 + random.below(200);
		writeFileSync(path, new Uint8Array(count), { flag: "a" });
		return `${count} zeros more`;
	},
	garble: (path) => {
		const bytes = readFileSync(path);
		const place = random.below(bytes.length);
		bytes[place] = bytes[place]! ^ (1 + random.below(255));
		writeFileSync(path, bytes);
		return `another byte at ${place} of ${bytes.length}`;
	},
	remove: (path) => {
		rmSync(path);
		return "removed";
	},
};

const logOf = (table: string): string => join(server.logs, `default/${uuids.get(table)}.0`);
/** The newest part of a table. */
const partOf = (table: string): string => {
	const folder = join(server.data, "store", uuids.get(table)!, ...(table === "m" ? [] : ["0"]));
	const parts = readdirSync(folder).filter((name) => /_\d+_\d+_\d+$/.test(name));
	return join(folder, parts.sort((a, b) => Number(b.split("_").at(-3)) - Number(a.split("_").at(-3)))[0]!);
};
const checkpointsOf = (view: string): string => join(server.data, `checkpoint/.mv-${uuids.get(view)}`);
const lastCheckpoint = (): string => {
	const epoch = (name: string): number => Number.parseInt(name, 10);
	const names = readdirSync(checkpointsOf("v")).filter((name) => epoch(name) > 0);
	return join(checkpointsOf("v"), names.sort((a, b) => epoch(b) - epoch(a))[0]!);
};

/** Files that are damaged, one in each run. */
const cases: Readonly<Record<string, { files: () => string[]; damages: readonly string[] }>> = {
	log: {
		files: () => filesOf(logOf("s")).filter((path) => path.endsWith(".log")),
		damages: ["cut", "cut last bytes", "zeros", "empty", "garble"],
	},
	index: { files: () => filesOf(logOf("s")).filter((path) => /(sn-pos|ts-sn)\.idx$/.test(path)), damages: ["cut", "zeros", "empty"] },
	part: { files: () => filesOf(partOf("s")), damages: ["cut", "empty"] },
	"merge-tree-part": { files: () => filesOf(partOf("m")), damages: ["cut", "empty"] },
	committed: {
		files: () => [join(server.data, "store", uuids.get("s")!, "0/committed_sn.txt")].filter((path) => existsSync(path)),
		damages: ["cut", "empty", "remove"],
	},
	checkpoint: { files: () => filesOf(lastCheckpoint()), damages: ["cut", "empty", "garble", "remove"] },
	"checkpoint-head": {
		files: () => filesOf(checkpointsOf("v")).filter((path) => join(path, "..") === checkpointsOf("v")),
		damages: ["cut", "empty", "remove"],
	},
	metadata: {
		files: () =>
			server.isReal
				? filesOf(join(server.folder, "proton-data/metastore/kv")).filter((path) => path.endsWith(".log"))
				: filesOf(join(server.data, "metadata")).concat(filesOf(join(server.data, "store")).filter((path) => path.endsWith(".sql"))),
		damages: ["cut", "empty"],
	},
};

async function insert(table: string, from: number, count: number): Promise<number> {
	const rows = Array.from({ length: count }, (_, i) => `(${from + i}, ${from + i})`).join(", ");
	return (await server.query(`insert into ${table} (id, v) values ${rows}`)).code;
}

/** What a client sees of all tables. */
async function look(isAfter: boolean): Promise<string> {
	const say = async (name: string, sql: string): Promise<string> => {
		const { code, text } = await server.query(sql);
		return `${name}=${code === 0 ? text.replaceAll("\t", "/") : `error ${code}`}`;
	};
	const values = [
		await say("s", "select count(), count_distinct(id) from table(s)"),
		await say("m", "select count(), count_distinct(id) from m"),
		await say("v", "select arg_max(n, _tp_sn), arg_max(d, _tp_sn) from table(v)"),
	];
	const ids: number[] = [];
	let failure = "";
	try {
		const sql = "select id from s settings seek_to='earliest', enable_backfill_from_historical_store=0";
		await server.follow(sql, (line) => ids.push(Number(line)) > 0, 1000);
	} catch (error) {
		failure = ` ${/Code: \d+/.exec(String(error))?.[0]}`;
	}
	values.push(`log=${ids.length}/${new Set(ids).size}${failure}`);
	return `${isAfter ? "then " : ""}${values.join(" ")}`;
}

async function main(): Promise<void> {
	rmSync(options.folder!, { recursive: true, force: true });
	await server.start();
	for (const sql of [
		"create stream s (id int64, v int64) settings flush_threshold_ms=200",
		"create stream m (id int64, v int64) engine=MergeTree order by id",
		"create materialized view v as select count() as n, sum(id) as d from s emit periodic 200ms settings checkpoint_interval=1",
	]) {
		await server.run(sql);
	}
	for (let i = 0; i < 12; i++) {
		if (i === 9) await sleep(Number(options.wait) * 1000);
		await insert("s", 1 + i * 10, 10);
		await insert("m", 1 + i * 10, 10);
		await sleep(300);
	}
	for (const line of (await server.run("select name, uuid from system.tables where database = 'default'")).split("\n")) {
		const [name, uuid] = line.split("\t");
		uuids.set(name!, uuid!);
	}
	await sleep(1500);
	console.log(`whole: ${await look(false)}`);
	for (const signal of ["SIGKILL", "SIGTERM"] as const) {
		if (!server.isRunning) {
			restore();
			await server.start();
		}
		await server.stop(signal);
		rmSync(saved, { recursive: true, force: true });
		cpSync(server.folder, saved, { recursive: true });
		for (const [name, { files, damages: ways }] of Object.entries(cases)) {
			if (!name.startsWith(options.only!) || (signal === "SIGTERM" && name !== "log")) continue;
			restore();
			for (const path of files()) {
				for (const way of ways) {
					const times = way === "empty" || way === "remove" ? 1 : Number(options.times);
					for (let i = 0; i < times; i++) await damage(name, path, way, signal);
				}
			}
		}
	}
}

/** Puts the files back as they were when the server ended. */
function restore(): void {
	rmSync(server.folder, { recursive: true, force: true });
	cpSync(saved, server.folder, { recursive: true });
}

async function damage(name: string, path: string, way: string, signal: string): Promise<void> {
	restore();
	if (statSync(path).size === 0 && way !== "remove") return;
	const what = `${signal === "SIGTERM" ? "clean " : ""}${name} ${basename(path)} ${damages[way]!(path)}`;
	let result: string;
	try {
		await server.start(20_000);
		await sleep(1000);
		result = await look(false);
		const codes = [await insert("s", 1001, 5), await insert("m", 1001, 5)];
		await sleep(1200);
		result += `; insert ${codes} ${await look(true)}`;
		await server.stop("SIGTERM");
		await server.start(20_000);
		await sleep(700);
		const again = await look(true);
		if (!result.endsWith(again)) result += `; restart ${again}`;
	} catch (error) {
		result = `no start: ${/Code: \d+[^\n]*/.exec(server.output)?.[0]?.slice(0, 200) ?? String(error).slice(0, 200)}`;
	}
	await server.stop("SIGKILL");
	console.log(`${what}: ${result}`);
}

try {
	await main();
} finally {
	await server.stop("SIGKILL");
}
