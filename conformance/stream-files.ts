/**
 * Moves the files of streams between Proton and this engine, both ways, and checks that the rows are the same afterwards.
 *
 *     node conformance/stream-files.ts fill  <url> <folder of Proton> <own folder>    while Proton runs
 *     node conformance/stream-files.ts swap  <url> <folder of Proton> <own folder>    while it does not
 *     node conformance/stream-files.ts check <url> <folder of Proton> <own folder>    while it runs again
 */
import { cpSync, existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Block } from "../src/common/block.ts";
import { DbError } from "../src/common/errors.ts";
import { LocalEngine } from "../src/engine.ts";
import { createOutput, formatSettingsFrom } from "../src/formats/index.ts";
import { QueryContext, Session } from "../src/interpreter/context.ts";
import { executeQuery } from "../src/interpreter/execute.ts";
import { DiskFiles } from "../src/storage/disk-files.ts";

const [step, url, theirs, ours] = process.argv.slice(2) as [string, string, string, string];

const typesOfAll = `i8 int8, i16 int16, i32 int32, i64 int64, i128 int128, i256 int256, u8 uint8, u16 uint16, u32 uint32, u64 uint64, u128 uint128,
	u256 uint256, f32 float32, f64 float64, dec decimal(12, 3), dec2 decimal(40, 5), s string, fs fixed_string(5), b bool, d date, d32 date32,
	dt datetime('UTC'), dt64 datetime64(6, 'UTC'), id uuid, ip ipv4, ip6 ipv6, e enum8('a' = 1, 'b' = 2), ai array(int32), aas array(array(string)),
	t tuple(x int32, y string), m map(string, int64), ni nullable(int32), ns nullable(string), lc low_cardinality(string),
	lcn low_cardinality(nullable(string)), few int64`;
const valuesOfAll = (rows: number, from: number): string => `select
	number - 5, number * 3, number * 100003 - 7, number * 10000000019, number * -7, to_int256(number) * 1000000007, number, number, number, number,
	number, number, number / 3, number / 7, number / 8, number / 16, 'text ' || to_string(number), left(hex(number), 5), number % 3 = 1,
	to_date('2024-02-28') + number % 400, to_date32('1950-01-01') + number, to_datetime('2025-01-01 00:00:00', 'UTC') + number,
	to_datetime64('2025-01-01 00:00:00', 6, 'UTC') + number, to_uuid('11111111-1111-4111-8111-11111111' || left_pad(to_string(number % 10000), 4, '0')),
	to_ipv4('10.0.' || to_string(number % 200) || '.1'), to_ipv6('fe80::' || hex(number % 60000)), if(number % 2 = 0, 'a', 'b'), range(to_int32(number % 5)),
	[['x', to_string(number)], [], ['y']], (number, to_string(number)), map_cast('k', number, 'l', 5), if(number % 3 = 0, null, number),
	if(number % 5 = 0, null, to_string(number)), 'c' || to_string(number % 7), if(number % 4 = 0, null, 'd' || to_string(number % 300)),
	if(number % 100 = 0, number, 0) from numbers(${from}, ${rows})`;

interface Case {
	readonly name: string;
	/** What follows the name in `CREATE STREAM`. */
	readonly definition: string;
	readonly shards?: number;
	/** Statements with `$` for the name. Rows of the last ones stay in the log if the engine ends soon enough. */
	readonly statements: readonly string[];
	readonly late?: readonly string[];
	readonly queries: readonly string[];
}

const everything = ["select count() from table($)", "select * from table($) order by _tp_sn, tuple_cast(*) limit 5000"];

const cases: readonly Case[] = [
	{
		name: "plain",
		definition: "(a int32, b string)",
		statements: ["insert into $ (a, b) values (1, 'x'), (2, 'y')", "insert into $ (a) select number from numbers(1000)"],
		late: ["insert into $ (a, b) values (3, 'late')"],
		queries: [
			...everything,
			"select a, b, _tp_sn, _tp_shard from $ limit 1003 settings seek_to = 'earliest', enable_backfill_from_historical_store = 0",
		],
	},
	{
		name: "types",
		definition: `(${typesOfAll})`,
		statements: [
			`insert into $ (* except (_tp_time, _tp_sn)) ${valuesOfAll(3000, 0)}`,
			`insert into $ (* except (_tp_time, _tp_sn)) ${valuesOfAll(50, 5000)}`,
		],
		queries: everything,
	},
	{
		name: "wide",
		definition: `(${typesOfAll}) settings min_bytes_for_wide_part = 0, min_rows_for_wide_part = 0`,
		statements: [`insert into $ (* except (_tp_time, _tp_sn)) ${valuesOfAll(20000, 0)}`],
		queries: [...everything, "select count(), sum(i32), sum(length(s)), sum(few) from table($) where i32 > 500000"],
	},
	{
		name: "packed",
		definition: "(a int64 codec(Delta, LZ4), b string codec(ZSTD(5)), c float64 codec(Gorilla)) settings logstore_codec = 'zstd'",
		statements: ["insert into $ (a, b, c) select number, repeat(to_string(number), 5), number / 3 from numbers(30000)"],
		queries: [...everything, "select count(), sum(a), max(b), sum(length(b)) from $ settings seek_to = 'earliest', query_mode = 'table'"],
	},
	{
		name: "sharded",
		definition:
			"(a int32, b string, index ib b type bloom_filter granularity 1) partition by a % 3 order by b settings shards = 3, sharding_expr = 'to_int32(a)', logstore_codec = 'lz4'",
		shards: 3,
		statements: [
			"insert into $ (a, b) select number, to_string(number) from numbers(5000)",
			"insert into $ (a, b) select number, to_string(number) from numbers(5000, 100)",
		],
		queries: [...everything, "select a, _tp_shard from table($) where b = '77'"],
	},
	{
		name: "versioned",
		definition: "(k int32, v string) primary key k settings mode = 'versioned_kv'",
		statements: [
			"insert into $ (k, v) select number % 100, to_string(number) from numbers(1000)",
			"insert into $ (k, v) values (5, 'new'), (200, 'more')",
		],
		queries: ["select k, v from table($) order by k", "select count() from table($)"],
	},
	{
		name: "changelog",
		definition: "(k int32, v string) primary key k settings mode = 'changelog_kv'",
		statements: [
			"insert into $ (k, v, _tp_delta) values (1, 'x', 1), (2, 'y', 1)",
			"insert into $ (k, v, _tp_delta) values (1, 'x', -1), (1, 'z', 1)",
		],
		queries: ["select k, v, _tp_delta from table($) order by k, v"],
	},
	{
		name: "deleted",
		definition: "(a int32, b string)",
		statements: ["insert into $ (a, b) select number, to_string(number) from numbers(1000)", "delete from $ where a % 10 = 3"],
		queries: [...everything, "select count(), sum(a) from table($) where a < 500"],
	},
];

/** Each stream is there twice: one gets its rows from Proton and one from this engine. */
const sides = ["proton", "own"] as const;
const uuidOf = (place: number, side: number): string => `7e57${side}000-0000-4000-8000-${String(place).padStart(12, "0")}`;
const nameOf = ({ name }: Case, side: string): string => `${side}_${name}`;

async function askProton(sql: string): Promise<string> {
	const response = await fetch(url, { method: "POST", body: sql, headers: { Authorization: `Basic ${btoa("proton:proton@t+")}` } });
	const text = await response.text();
	return response.ok ? text : text.trim();
}

const engine = new LocalEngine({
	files: new DiskFiles(ours),
	log: (level, source, message) => {
		if (level === "error" || level === "warning") console.log(level, source, message);
	},
});
const session = new Session(engine, "proton");

async function askOwn(sql: string): Promise<string> {
	const context = new QueryContext(session);
	try {
		const { header, rows, format = "TabSeparated" } = await executeQuery(sql, context);
		if (!rows) return "";
		const output = createOutput(format, header, formatSettingsFrom(context.settings));
		for await (const chunk of rows) {
			output.write(
				new Block(
					header.map(({ name, type }, i) => ({ name, type, column: chunk.columns[i]! })),
					chunk.rows,
				),
			);
		}
		output.finish();
		return Buffer.from(output.take()).toString();
	} catch (error) {
		if (error instanceof DbError) return error.display();
		throw error;
	}
}

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const answersFile = join(ours, "answers.json");
let failures = 0;

async function run(ask: (sql: string) => Promise<string>, sql: string): Promise<void> {
	const answer = await ask(sql);
	if (!answer) return;
	failures++;
	console.log(`${sql.slice(0, 200)}\n  ${answer.slice(0, 500)}`);
}

async function fill(): Promise<void> {
	await engine.start();
	const answers: Record<string, string> = {};
	const both = [askProton, askOwn] as const;
	for (const [place, one] of cases.entries()) {
		for (const [side, sideName] of sides.entries()) {
			const name = nameOf(one, sideName);
			for (const ask of both) await run(ask, `create stream ${name} UUID '${uuidOf(place, side)}' ${one.definition}`);
			for (const statement of one.statements) await run(both[side]!, statement.replaceAll("$", name));
		}
	}
	await wait(4000);
	for (const one of cases) {
		for (const [side, sideName] of sides.entries()) {
			const name = nameOf(one, sideName);
			const ask = both[side]!;
			for (const statement of one.late ?? []) await run(ask, statement.replaceAll("$", name));
			for (const query of one.queries) {
				if (!one.late) answers[query.replaceAll("$", name)] = await ask(query.replaceAll("$", name));
				else answers[query.replaceAll("$", name)] = "later";
			}
		}
	}
	await wait(3000);
	for (const query of Object.keys(answers)) {
		if (answers[query] === "later") answers[query] = await (query.includes("proton_") ? askProton : askOwn)(query);
	}
	writeFileSync(answersFile, JSON.stringify(answers, undefined, "\t"));
	await engine.stop();
}

function swap(): void {
	const move = (from: string, to: string, uuid: string): void => {
		const folder = join("store", uuid);
		if (!existsSync(join(from, folder))) console.log(`${folder} is missing in ${from}`);
		rmSync(join(to, folder), { recursive: true, force: true });
		cpSync(join(from, folder), join(to, folder), { recursive: true });
		const logs = join("nativelog", "default");
		for (const log of readdirSync(join(to, logs))) if (log.startsWith(uuid)) rmSync(join(to, logs, log), { recursive: true });
		for (const log of readdirSync(join(from, logs))) {
			if (log.startsWith(uuid)) cpSync(join(from, logs, log), join(to, logs, log), { recursive: true });
		}
	};
	for (const place of cases.keys()) {
		move(theirs, ours, uuidOf(place, 0));
		move(ours, theirs, uuidOf(place, 1));
	}
}

async function check(): Promise<void> {
	await engine.start();
	const answers = JSON.parse(readFileSync(answersFile, "utf8")) as Record<string, string>;
	let same = 0;
	for (const [query, answer] of Object.entries(answers)) {
		const isProtons = query.includes("proton_");
		const other = await (isProtons ? askOwn : askProton)(query);
		if (other === answer) {
			same++;
			continue;
		}
		failures++;
		const [a, b] = [answer.split("\n"), other.split("\n")];
		const line = a.findIndex((text, i) => text !== b[i]);
		console.log(`${query}\n  ${a.length} and ${b.length} lines, first difference in line ${line + 1}:`);
		console.log(`  written by ${isProtons ? "Proton" : "own"}: ${a[line]?.slice(0, 600)}\n  read by the other: ${b[line]?.slice(0, 600)}`);
	}
	for (const one of cases) {
		for (const [side, sideName] of sides.entries()) {
			// Goes on where the other one has stopped.
			const ask = side === 0 ? askOwn : askProton;
			const name = nameOf(one, sideName);
			const before = await ask(`select max(_tp_sn), count() from table(${name})`);
			await run(ask, one.statements[0]!.replaceAll("$", name));
			await wait(2500);
			console.log(`${name}: ${before.trim()} -> ${(await ask(`select max(_tp_sn), count() from table(${name})`)).trim()}`);
		}
	}
	console.log(`${same} of ${Object.keys(answers).length} answers are the same`);
	await engine.stop();
}

if (step === "fill") await fill();
else if (step === "swap") swap();
else await check();
process.exit(failures > 0 ? 1 : 0);
