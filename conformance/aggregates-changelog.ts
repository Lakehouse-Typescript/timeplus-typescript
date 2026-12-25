/**
 * Compares the aggregate functions that can take rows out again with a running Proton. The rows come from streams with
 * `mode = 'changelog'`, which are made for this and dropped at the end.
 *
 *     PROTON_URL=http://localhost:3218 node --experimental-strip-types conformance/aggregates-changelog.ts [part of a call …]
 */
import { createGroups, getAggregateFunction } from "../src/aggregates/index.ts";
import type { Column, ColumnVector } from "../src/columns/index.ts";
import { ByteReader, ByteWriter } from "../src/common/bytes.ts";
import { DbError } from "../src/common/errors.ts";
import { Settings } from "../src/common/settings.ts";
import { formatSettingsFrom, getSerialization } from "../src/serialization/index.ts";
import { type DataType, parseType, types } from "../src/types/index.ts";
import { values } from "./aggregates-cases.ts";
import { reference } from "./reference.ts";

const format = formatSettingsFrom(new Settings());
const PREFIX = "aggregates_changelog";

/** Which row a row takes out again; the others are new. `n` counts all rows. */
const patterns: Readonly<Record<string, { rows: number; isRetraction: string; row: string }>> = {
	few: { rows: 320, isRetraction: "n % 4 = 3 and int_div(n, 4) % 8 >= 4", row: "(int_div(n, 32) * 8 + 7 - int_div(n, 4) % 8) * 4 + 1" },
	many: { rows: 300, isRetraction: "n % 10 >= 6", row: "n - 6" },
	all: { rows: 40, isRetraction: "n % 2 = 1", row: "n - 1" },
	one: { rows: 1, isRetraction: "false", row: "n" },
	long: { rows: 400, isRetraction: "n % 200 >= 100", row: "n - 100" },
};

const columns: Record<string, string> = {};
for (const type of [
	...[
		"uint8",
		"uint32",
		"uint64",
		"int8",
		"int16",
		"int32",
		"int64",
		"int128",
		"uint256",
		"float32",
		"float64",
		"small",
		"smallInt",
		"real32",
		"real64",
	],
	...[
		"decimal32",
		"decimal64",
		"decimal128",
		"decimal256",
		"bool",
		"date",
		"datetime",
		"datetime64",
		"enum8",
		"string",
		"fixed_string",
		"uuid",
		"ipv4",
		"ipv6",
	],
	...["array", "strings", "tuple"],
]) {
	columns[type] = values[type]!(1);
	if (/^(int32|small|real64|string|decimal64|datetime64|float32)$/.test(type)) {
		columns[`nullable_${type}`] = `if(city_hash64(number, 9) % 3 = 0, null, ${values[type]!(2)})`;
	}
}
columns.condition = "city_hash64(number, 50) % 3 = 0";

const isSummable = (column: string): boolean => /int|float|real|small|decimal|bool/.test(column);

interface Call {
	readonly name: string;
	readonly parameters: readonly number[];
	readonly args: readonly string[];
}

const textOf = ({ name, parameters, args }: Call): string => {
	const isSeparate = parameters.length > 0 && !/_k(_|$)/.test(name);
	const [first, ...rest] = args;
	if (isSeparate) return `${name}(${parameters.join(", ")})(${args.join(", ")})`;
	return `${name}(${[...(first ? [first] : []), ...parameters, ...rest].join(", ")})`;
};

function* calls(): Generator<Call> {
	yield { name: "count", parameters: [], args: [] };
	const plain = Object.keys(columns).filter((column) => column !== "condition");
	for (const column of plain) {
		const of = (name: string, ...parameters: number[]): Call => ({ name, parameters, args: [column] });
		yield of("count");
		if (isSummable(column)) for (const name of ["sum", "sum_kahan", "sum_with_overflow", "avg"]) yield of(name);
		for (const name of ["max", "min", "unique", "unique_exact", "group_uniq_array", "group_array"]) yield of(name);
		for (const name of ["min_k", "max_k"]) for (const count of [1, 3, 20]) yield of(name, count);
		yield { name: "max_k", parameters: [2], args: [column, "small", "string"] };
		yield { name: "min_k", parameters: [2], args: ["small", column] };
		for (const count of [1, 5]) yield of("group_array_sorted", count);
		yield of("group_array", 3);
		yield of("group_uniq_array", 3);
		for (const other of ["small", "string", "nullable_int32"]) {
			for (const name of ["arg_min", "arg_max"]) {
				yield { name, parameters: [], args: [column, other] };
				yield { name, parameters: [], args: [other, column] };
			}
		}
		for (const name of ["count", "max", "min", "unique", "unique_exact", "group_array", "group_uniq_array"]) yield of(`${name}_distinct`);
		if (isSummable(column)) for (const name of ["sum", "avg"]) yield of(`${name}_distinct`);
		for (const name of ["count", "max", "min", "unique", "unique_exact", "group_array", "group_uniq_array", "count_distinct"]) {
			yield { name: `${name}_if`, parameters: [], args: [column, "condition"] };
		}
		if (isSummable(column))
			for (const name of ["sum", "avg", "sum_kahan"]) yield { name: `${name}_if`, parameters: [], args: [column, "condition"] };
		yield { name: "arg_max_if", parameters: [], args: ["string", column, "condition"] };
	}
	yield { name: "count_if", parameters: [], args: ["condition"] };
}

/** The function and the arguments that a query over a changelog gets for a call. */
function forChangelog({ name, args }: Call): { name: string; args: readonly string[] } {
	const [, base, suffixes] = /^(.*?)((?:_distinct)?(?:_if)?)$/.exec(name)!;
	const changed = `__${base}_retract${suffixes!.replace("_distinct", "_distinct_retract")}`;
	const list = args.slice();
	const place = list.length - (name.endsWith("_if") ? 1 : 0);
	if (/^__count_retract(_if)?$/.test(changed) && place > 0) list[0] = "_tp_delta";
	else list.splice(place, 0, "_tp_delta");
	return { name: changed, args: list };
}

/** Arrays come out in the order of a hash table with a random seed: only what they hold can be compared, or how much of it. */
function asArray(call: Call, value: unknown): string | undefined {
	if (!/^group_(uniq_)?array(_distinct|_if)*$/.test(call.name) || !Array.isArray(value)) return undefined;
	if (call.parameters.length > 0) return `${value.length} elements`;
	return JSON.stringify(
		value
			.map((one) => JSON.stringify(one, (_, part) => (typeof part === "bigint" ? String(part) : Object.is(part, -0) ? "-0" : part)))
			.sort(),
	);
}

function readRows(bytes: Uint8Array): { names: string[]; types: DataType[]; columns: Column[] } {
	const input = new ByteReader(bytes);
	const count = input.varUInt();
	const names = Array.from({ length: count }, () => input.string());
	const list = Array.from({ length: count }, () => parseType(input.string()));
	const builders = list.map((type) => type.builder());
	while (!input.atEnd) for (const [i, type] of list.entries()) getSerialization(type).readBinary(input, builders[i]!, format);
	return { names, types: list, columns: builders.map((builder) => builder.finish()) };
}

function textAt(type: DataType, column: Column, row: number): string {
	const output = new ByteWriter();
	getSerialization(type).writeText("quoted", column, row, output, format);
	return output.toString();
}

/** Type and value of the first row. */
const answerAt = (call: Call, type: DataType, column: Column): string =>
	`${type.name} ${asArray(call, column.get(0)) ?? textAt(type, column, 0)}`;

/** Proton cuts blocks where rows to add and rows to take out meet. */
function runsOf(delta: Int8Array): [start: number, end: number][] {
	const runs: [number, number][] = [];
	let start = 0;
	for (let row = 1; row <= delta.length; row++) {
		if (row < delta.length && delta[row] === delta[start]) continue;
		runs.push([start, row]);
		start = row;
	}
	return runs;
}

const wanted = process.argv.slice(2);
const stats = { checked: 0, failed: 0 };

async function must(sql: string): Promise<Uint8Array> {
	const { code, text, bytes } = await reference(sql, "RowBinaryWithNamesAndTypes");
	if (code !== 0) throw new Error(`${sql.slice(0, 200)}: ${text}`);
	return bytes;
}

function report(title: string, ours: string, theirs: string): void {
	stats.failed++;
	if (stats.failed <= Number(process.env.MOST ?? 60))
		console.log(`${title}\n    ours   ${ours.slice(0, 300)}\n    proton ${theirs.slice(0, 300)}`);
}

/** What Proton answers to each call: type and value, or the error. Looks for the calls that fail by halves. */
async function answersOf(stream: string, end: string, list: readonly Call[]): Promise<string[]> {
	const sql =
		`SELECT ${list.map((call, i) => `${textOf(call)} AS r${i}`).join(", ")} FROM ${stream}${end} ` +
		"LIMIT 1 EMIT PERIODIC 300ms SETTINGS seek_to = 'earliest', max_threads = 1";
	const { code, text, bytes } = await reference(sql, "RowBinaryWithNamesAndTypes");
	if (code === 0) {
		const { types: resultTypes, columns: results } = readRows(bytes);
		return resultTypes.map((type, i) => (results[i]!.size > 0 ? answerAt(list[i]!, type, results[i]!) : "no row"));
	}
	if (list.length > 1) {
		const half = list.length >> 1;
		return (await Promise.all([answersOf(stream, end, list.slice(0, half)), answersOf(stream, end, list.slice(half))])).flat();
	}
	const [, message = text] = /DB::\w*Exception: ([\s\S]*?)\.? \(\w+\) \(version/.exec(text) ?? [];
	return [`${code} ${message.replace(/\.?: While executing \w+$/, "")}`];
}

async function compare(pattern: string, stream: string, list: readonly Call[]): Promise<void> {
	const data = readRows(await must(`SELECT * EXCEPT (_tp_time, _tp_sn), _tp_delta FROM table(${stream}) ORDER BY n`));
	const rows = data.columns[0]!.size;
	const at = (column: string) => data.names.indexOf(column);
	const delta = (data.columns[at("_tp_delta")] as ColumnVector).data as Int8Array;
	const compareAll = async (end: string) => {
		const parts: Call[][] = [];
		for (let start = 0; start < list.length; start += 40) parts.push(list.slice(start, start + 40));
		const answers = (await Promise.all(parts.map((part) => answersOf(stream, end, part)))).flat();
		for (const [i, call] of list.entries()) {
			stats.checked++;
			const { name, args } = forChangelog(call);
			const title = `${pattern} ${textOf(call)}${end}`;
			let ours: string;
			try {
				const aggregate = getAggregateFunction(
					name,
					args.map((arg) => (arg === "_tp_delta" ? types.int8 : data.types[at(arg)]!)),
					call.parameters,
				);
				const inputs = args.map((arg) => data.columns[at(arg)]!);
				const states = createGroups(aggregate);
				states.ensure(2);
				const groups = new Uint32Array(rows).fill(1);
				for (const [from, to] of runsOf(delta)) {
					// Proton has a function for many groups, which can differ
					if (end) states.add(groups, inputs, from, to, delta);
					else states.addToOne(1, inputs, from, to, delta);
				}
				ours = answerAt(call, aggregate.resultType, states.results(Uint32Array.of(1)));
			} catch (error) {
				ours = error instanceof DbError ? `${error.code} ${error.message.replace(/\.$/, "")}` : ((error as Error).stack ?? String(error));
			}
			if (ours !== answers[i]) report(title, ours, answers[i]!);
		}
	};
	await Promise.all([compareAll(""), compareAll(" GROUP BY n * 0")]);
}

const names = Object.keys(columns);
const list = [...calls()].filter((call) => wanted.length === 0 || wanted.some((part) => textOf(call).includes(part)));
const head = readRows(await must(`SELECT ${names.map((name) => `${columns[name]} AS ${name}`).join(", ")} FROM numbers(1)`));
for (const [pattern, { rows, isRetraction, row }] of Object.entries(patterns)) {
	const stream = `${PREFIX}_${pattern}`;
	await must(`DROP STREAM IF EXISTS ${stream}`);
	await must(
		`CREATE STREAM ${stream} (n uint64, ${names.map((name, i) => `${name} ${head.types[i]!.name}`).join(", ")}) SETTINGS mode = 'changelog'`,
	);
	try {
		const source = `(SELECT number AS n, (${isRetraction}) AS is_retraction, if(is_retraction, (${row})::uint64, n) AS source FROM numbers(${rows}))`;
		await must(
			`INSERT INTO ${stream} (n, ${names.join(", ")}, _tp_delta) SELECT n + 1000 AS n, ${names.map((name) => `${columns[name]} AS ${name}`).join(", ")}, delta ` +
				`FROM (SELECT n, source AS number, if(is_retraction, -1, 1)::int8 AS delta FROM ${source})`,
		);
		for (let tries = 0; tries < 50; tries++) {
			const { text } = await reference(`SELECT count() FROM table(${stream})`, "TabSeparated");
			if (Number(text) === rows) break;
			await new Promise((resolve) => setTimeout(resolve, 200));
		}
		await compare(pattern, stream, list);
	} finally {
		await must(`DROP STREAM IF EXISTS ${stream}`);
	}
}
console.log(stats);
