/**
 * Kills a server with SIGKILL while many clients insert over HTTP and the native protocol with `async_insert`, starts it again, and looks
 * whether the rows of all inserts that were answered are there, once.
 *
 * node conformance/killed-inserts.ts --folder=/tmp/killed [--program=…] [--port=27700] [--kills=5] [--http=40] [--tcp=20] [--async=0,1]
 * With `--program=/usr/local/bin/proton` a real Proton is killed.
 */

import { rmSync } from "node:fs";
import { request } from "node:http";
import { parseArgs } from "node:util";
import { TcpLink } from "../src/client/link.ts";
import { ColumnVector } from "../src/columns/index.ts";
import { Block } from "../src/common/block.ts";
import { Settings } from "../src/common/settings.ts";
import { types } from "../src/types/index.ts";
import { Random } from "./random-queries.ts";
import { ServerProcess, sleep } from "./server-process.ts";

const { values: options } = parseArgs({
	options: {
		folder: { type: "string", default: "/tmp/killed" },
		program: { type: "string" },
		port: { type: "string", default: "27700" },
		kills: { type: "string", default: "5" },
		http: { type: "string", default: "40" },
		tcp: { type: "string", default: "20" },
		/** Values of `async_insert` to choose from. */
		async: { type: "string", default: "1" },
		seed: { type: "string", default: "1" },
	},
});
rmSync(options.folder, { recursive: true, force: true });
const server = new ServerProcess({ folder: options.folder, port: Number(options.port), program: options.program });
const random = new Random(Number(options.seed));

interface Insert {
	readonly batch: number;
	readonly rows: number;
	readonly table: string;
	/** Number of blocks or parts of a body that it is sent in. */
	readonly pieces: number;
	readonly settings: Readonly<Record<string, string>>;
	state: "open" | "answered" | "failed";
}

const setup = {
	killed_1: "create stream killed_1 (batch int64, i int64)",
	killed_3: "create stream killed_3 (batch int64, i int64) settings shards=3",
	killed_mt: "create stream killed_mt (batch int64, i int64) engine=MergeTree order by batch",
};
const inserts: Insert[] = [];
const errors = new Map<string, number>();
let isLoading = false;

function newInsert(): Insert {
	const rows = random.pick([1, 1, 10, 300, 5000]);
	const settings = { async_insert: random.pick(options.async.split(",")), wait_for_async_insert: random.pick(["0", "1"]) };
	const insert: Insert = {
		batch: inserts.length + 1,
		rows,
		table: random.pick(Object.keys(setup)),
		pieces: rows > 1 ? random.pick([1, 1, 4]) : 1,
		settings,
		state: "open",
	};
	inserts.push(insert);
	return insert;
}

/** The numbers of the rows that belong to one piece. */
const part = ({ rows, pieces }: Insert, piece: number): number[] =>
	Array.from({ length: Math.floor(((piece + 1) * rows) / pieces) - Math.floor((piece * rows) / pieces) }, (_, i) => i).map(
		(i) => i + Math.floor((piece * rows) / pieces),
	);

function failed(insert: Insert, error: unknown): void {
	insert.state = "failed";
	const text = String((error as Error).message || error).split("\n")[0]!;
	const kind = /Code: \d+/.exec(text)?.[0] ?? text.replace(/\d+/g, "…");
	errors.set(kind, (errors.get(kind) ?? 0) + 1);
}

function insertOverHttp(insert: Insert): Promise<void> {
	return new Promise((done, broken) => {
		const query = new URLSearchParams({ query: `insert into ${insert.table} (batch, i) format TSV`, ...insert.settings });
		const headers = { authorization: `Basic ${btoa("proton:proton@t+")}` };
		const asked = request(`${server.url}/?${query}`, { method: "POST", headers }, (response) => {
			let text = "";
			response.on("data", (bytes: Buffer) => {
				text += bytes.toString("latin1");
			});
			response.on("error", broken);
			response.on("end", () => (response.statusCode === 200 && text === "" ? done() : broken(new Error(text))));
		});
		asked.on("error", broken);
		(async () => {
			for (let piece = 0; piece < insert.pieces; piece++) {
				if (piece > 0) await sleep(random.below(60));
				asked.write(
					part(insert, piece)
						.map((i) => `${insert.batch}\t${i}\n`)
						.join(""),
				);
			}
			asked.end();
		})().catch(broken);
	});
}

async function insertOverTcp(link: TcpLink, insert: Insert): Promise<void> {
	const settings = new Settings();
	for (const [name, value] of Object.entries(insert.settings)) settings.set(name, value);
	await link.sendQuery({ text: `insert into ${insert.table} (batch, i) values`, id: "", settings, parameters: new Map() });
	await link.sendBlock(undefined);
	const receive = async (last: "data" | "end"): Promise<void> => {
		for (;;) {
			const packet = await link.receive();
			if (packet.kind === "exception") throw packet.error;
			if (packet.kind === last) return;
		}
	};
	await receive("data");
	for (let piece = 0; piece < insert.pieces; piece++) {
		if (piece > 0) await sleep(random.below(60));
		const numbers = part(insert, piece);
		const column = (values: readonly number[]): ColumnVector => ColumnVector.of("i64", values.map(BigInt));
		const columns = [
			{ name: "batch", type: types.int64, column: column(numbers.map(() => insert.batch)) },
			{ name: "i", type: types.int64, column: column(numbers) },
		];
		await link.sendBlock(new Block(columns, numbers.length));
	}
	await link.sendBlock(undefined);
	await receive("end");
}

async function keepInserting(insertOne: (insert: Insert) => Promise<void>): Promise<void> {
	while (isLoading) {
		const insert = newInsert();
		try {
			await insertOne(insert);
			insert.state = "answered";
		} catch (error) {
			failed(insert, error);
			return;
		}
	}
}

async function overTcp(): Promise<void> {
	const link = new TcpLink({
		addresses: [{ host: "127.0.0.1", port: server.tcpPort }],
		user: "proton",
		password: "proton@t+",
		database: "default",
		quotaKey: "",
		isCompressed: true,
		connectTimeout: 10_000,
	});
	try {
		await link.open();
	} catch {
		// The server was killed before.
		return;
	}
	await keepInserting((insert) => insertOverTcp(link, insert));
	link.close();
}

/** How many rows of each insert are there, and how many of them are different. */
async function found(table: string): Promise<Map<number, readonly [rows: number, different: number]>> {
	const from = table === "killed_mt" ? table : `table(${table})`;
	const text = await server.run(`select batch, count(), count_distinct(i) from ${from} group by batch`);
	const lines = text === "" ? [] : text.split("\n");
	return new Map(lines.map((line) => line.split("\t").map(Number)).map(([batch, rows, different]) => [batch!, [rows!, different!]]));
}

/** Looks for the rows of all inserts so far. The rows of a stream come from its log to its parts after a while. */
async function check(): Promise<string> {
	const count = { lost: 0, doubled: 0, whole: 0, partly: 0, absent: 0 };
	for (const table of Object.keys(setup)) {
		const own = inserts.filter((insert) => insert.table === table);
		let there = await found(table);
		const isThere = ({ batch, rows }: Insert): boolean => there.get(batch)?.[1] === rows;
		for (const end = performance.now() + 20_000; performance.now() < end; there = await found(table)) {
			if (own.every((insert) => insert.state !== "answered" || isThere(insert))) break;
			await sleep(200);
		}
		for (const insert of own) {
			const [rows, different] = there.get(insert.batch) ?? [0, 0];
			if (rows !== different) count.doubled++;
			if (insert.state === "answered") {
				if (!isThere(insert)) {
					count.lost++;
					console.log(`  !! ${table}: ${different} of ${insert.rows} rows of an answered insert, ${JSON.stringify(insert)}`);
				}
			} else if (different === 0) count.absent++;
			else if (different === insert.rows) count.whole++;
			else count.partly++;
		}
	}
	if (count.lost + count.doubled > 0) process.exitCode = 1;
	return `lost ${count.lost}, doubled ${count.doubled}; of those without an answer ${count.whole} are there, ${count.partly} partly, ${count.absent} not`;
}

await server.start();
try {
	for (const sql of Object.values(setup)) await server.run(sql);
	for (let round = 1; round <= Number(options.kills); round++) {
		isLoading = true;
		const clients = Promise.all([
			...Array.from({ length: Number(options.http) }, () => keepInserting(insertOverHttp)),
			...Array.from({ length: Number(options.tcp) }, overTcp),
		]);
		await Promise.all([clients, sleep(1000 + random.below(2000)).then(() => server.stop("SIGKILL"))]);
		isLoading = false;
		const answered = inserts.filter(({ state }) => state === "answered").length;
		const time = await server.start();
		console.log(
			`kill ${round}: ${answered} inserts answered, ${inserts.length - answered} not; up again after ${time} ms; ${await check()}`,
		);
	}
	console.log(`What clients saw: ${[...errors].map(([kind, count]) => `${count} times ${JSON.stringify(kind)}`).join(", ")}`);
} finally {
	await server.stop();
}
