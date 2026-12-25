/**
 * Times the steps of a query over large inputs:
 *
 *   node --experimental-strip-types --no-warnings bench/processors.ts [part of a name]
 *
 * Every line has the processor time and the time on the clock of the best of three runs, without the time to make the input.
 */

import { runLocally } from "../conformance/local.ts";
import { encodeUtf8 } from "../src/common/bstr.ts";

interface Case {
	readonly name: string;
	/** The input alone; its time is taken off. */
	readonly input: string;
	readonly query: string;
	/** Milliseconds that the case should not go over. */
	readonly goal?: number;
}

const input = (keys: string, rows: number): string => `(select ${keys} from numbers(${rows}))`;
const readAll = (source: string): string => `select count() from ${source} where not ignore(*)`;

const numbers = input("int_hash64(number) % 1000000 as k", 10_000_000);
const strings = input("to_string(number % 1000) as k", 10_000_000);
const random = input("int_hash64(number) as k", 10_000_000);
const table = input("number as k, number as w", 1_000_000);
const events = input("int_hash64(number) % 1000 as k, number as v", 1_000_000);

const cases: readonly Case[] = [
	{
		name: "group by int64, 1M groups",
		input: readAll(numbers),
		query: `select count(), sum(c) from (select k, count() as c from ${numbers} group by k)`,
		goal: 1000,
	},
	{
		name: "group by string, 1k groups",
		input: readAll(strings),
		query: `select count(), sum(c) from (select k, count() as c from ${strings} group by k)`,
		goal: 700,
	},
	{ name: "order by int64", input: readAll(random), query: `select sum(ignore(k)) from (select k from ${random} order by k)`, goal: 2000 },
	{ name: "order by int64 limit 100", input: readAll(random), query: `select sum(k) from (select k from ${random} order by k limit 100)` },
	{
		name: "join 10M rows with 1M rows",
		input: readAll(numbers),
		query: `select count(), sum(w) from ${numbers} as a join ${table} as b on a.k = b.k`,
		goal: 2000,
	},
	{ name: "distinct int64, 1M values", input: readAll(numbers), query: `select count() from (select distinct k from ${numbers})` },
	{
		name: "sum over the rows of a key, 1M rows",
		input: readAll(events),
		query: `select sum(s) from (select sum(v) over (partition by k order by v) as s from ${events})`,
	},
];

async function best(sql: string): Promise<[cpu: number, wall: number]> {
	let result: [number, number] = [Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY];
	for (let i = 0; i < 3; i++) {
		const [cpu, start] = [process.cpuUsage(), performance.now()];
		await runLocally(encodeUtf8(sql), "TSV", { max_threads: "1" });
		const { user, system } = process.cpuUsage(cpu);
		const spent = (user + system) / 1000;
		if (spent < result[0]) result = [spent, performance.now() - start];
	}
	return result;
}

const wanted = process.argv[2] ?? "";
for (const { name, input, query, goal } of cases) {
	if (!name.includes(wanted)) continue;
	const [inputCpu, inputWall] = await best(input);
	const [cpu, wall] = await best(query);
	const times = `${Math.round(cpu - inputCpu)} ms of the processor, ${Math.round(wall - inputWall)} ms`;
	console.log(`${name.padEnd(40)}${times}${goal ? ` (goal ${goal} ms)` : ""}`);
}
if (wanted && !cases.some(({ name }) => name.includes(wanted))) console.log(`No case has "${wanted}" in its name.`);
