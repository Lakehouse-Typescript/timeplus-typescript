/**
 * Sorts, aggregations and joins that put parts of their data on disk: the same rows in the same blocks as in Proton. The events tell
 * whether something went to disk at all. For sorts and aggregations their numbers can differ, since both measure memory in their own ways,
 * and then groups have another order.
 *
 * node conformance/spilling.ts --ours=http://localhost:14123 --real=http://localhost:15123 [--only=join] [--verbose]
 */

import { createHash } from "node:crypto";
import { parseArgs } from "node:util";

const { values: options } = parseArgs({
	options: {
		ours: { type: "string", default: "http://localhost:14123" },
		real: { type: "string", default: "http://localhost:15123" },
		only: { type: "string", default: "" },
		verbose: { type: "boolean", default: false },
	},
});

type SettingsOf = Readonly<Record<string, string | number>>;

interface Case {
	readonly name: string;
	readonly sql: string;
	/** The query runs once with each of them. */
	readonly settings: readonly SettingsOf[];
	/** Nothing goes to disk. */
	readonly inMemory?: boolean;
}

/** Shows where the blocks of a query begin, too. */
const inBlocks = (sql: string): string => `SELECT *, row_number_in_block() FROM (${sql})`;

const sizes = (name: string, ...bytes: number[]): SettingsOf[] => bytes.map((size) => ({ [name]: size }));
const sort = sizes("max_bytes_before_external_sort", 1, 3_000_000, 20_000_000);
const group = sizes("max_bytes_before_external_group_by", 1, 20_000_000, 100_000_000_000);

/** Rows of both sides, with some keys that only one of them has. */
const sides = (kind: string, key: (row: string) => string): string =>
	`SELECT l.k, x, r.k, y, s FROM (SELECT ${key("number * 7 % 100003")} AS k, number AS x FROM numbers(200000)) AS l ${kind} JOIN ` +
	`(SELECT ${key("number * 11 % 90001 + 20000")} AS k, number AS y, repeat('s', number % 20) AS s FROM numbers(150000)) AS r ON l.k = r.k`;
const plain = (row: string): string => row;
const text = (row: string): string => `to_string(${row})`;
const nullable = (row: string): string => `if(number % 50 = 0, null, ${row})`;
const grace: readonly SettingsOf[] = [
	{ join_algorithm: "grace_hash", max_bytes_in_join: 4_000_000 },
	{ join_algorithm: "grace_hash", max_rows_in_join: 10_000, max_block_size: 5000 },
	{ join_algorithm: "grace_hash", grace_hash_join_initial_buckets: 8 },
];
/** Where a chunk ends behind the last match of a row, Proton can give the row once more without one, so one of them has no limit for chunks. */
const partial: readonly SettingsOf[] = [
	{ join_algorithm: "partial_merge", max_bytes_in_join: 500_000, max_block_size: 5000, join_on_disk_max_files_to_merge: 4 },
	{
		join_algorithm: "partial_merge",
		max_rows_in_join: 40_000,
		partial_merge_join_rows_in_right_blocks: 10_000,
		max_joined_block_size_rows: 0,
	},
	{ join_algorithm: "auto", max_bytes_in_join: 6_000_000, max_block_size: 20_000 },
	{ join_algorithm: "auto", default_max_bytes_in_join: 2_500_000, max_block_size: 20_000 },
];

const joins: readonly Case[] = [
	...["INNER", "LEFT", "RIGHT", "FULL", "ANY INNER", "ANY LEFT", "ANY RIGHT", "SEMI LEFT", "SEMI RIGHT", "ANTI LEFT", "ANTI RIGHT"].map(
		(kind): Case => ({ name: `join: ${kind.toLowerCase()} in buckets`, sql: sides(kind, plain), settings: grace }),
	),
	...["INNER", "LEFT", "RIGHT", "FULL", "ANY INNER", "ANY LEFT", "SEMI LEFT"].map(
		(kind): Case => ({ name: `join: ${kind.toLowerCase()} merged`, sql: sides(kind, plain), settings: partial }),
	),
	{ name: "join: texts", sql: sides("FULL", text), settings: [...grace, ...partial] },
	{ name: "join: null", sql: sides("FULL", nullable), settings: [...grace, ...partial] },
	{
		name: "join: more than one key",
		sql: "SELECT * FROM (SELECT number % 7000 AS a, to_string(number % 3) AS b, number AS x FROM numbers(30000)) AS l FULL JOIN (SELECT number % 8000 AS a, to_string(number % 4) AS b, number AS y FROM numbers(40000)) AS r USING (a, b)",
		settings: [...grace, ...partial].map((s) => ({ ...s, join_use_nulls: 1 })),
	},
	{
		name: "join: conditions",
		sql: "SELECT * FROM (SELECT number % 7000 AS a, number AS x FROM numbers(30000)) AS l LEFT JOIN (SELECT number % 8000 AS a, number AS y FROM numbers(40000)) AS r ON l.a = r.a AND l.x % 3 = 1 AND r.y % 2 = 0",
		settings: [...grace, ...partial],
	},
	{
		name: "join: too many buckets",
		sql: sides("INNER", plain),
		settings: [{ join_algorithm: "grace_hash", max_rows_in_join: 10_000, grace_hash_join_max_buckets: 4 }],
	},
];

const cases: readonly Case[] = [
	...joins,
	{ name: "sort: numbers", sql: "SELECT number * 7919 % 1000003 AS n, number FROM numbers(1000000) ORDER BY n", settings: sort },
	{ name: "sort: down, two keys", sql: "SELECT number % 1000 AS a, number AS b FROM numbers(700000) ORDER BY a DESC, b", settings: sort },
	{ name: "sort: equal keys", sql: "SELECT number % 10 AS a, number FROM numbers(700000) ORDER BY a", settings: sort },
	{ name: "sort: sorted already", sql: "SELECT number FROM numbers(700000) ORDER BY number", settings: sort },
	{ name: "sort: sorted down", sql: "SELECT number FROM numbers(700000) ORDER BY number DESC", settings: sort },
	{
		name: "sort: texts",
		sql: "SELECT to_string(number * 7919 % 1000003) AS s, repeat('x', number % 30) AS r FROM numbers(500000) ORDER BY s",
		settings: sort,
	},
	{
		name: "sort: many types",
		sql: `SELECT if(number % 7 = 0, null, city_hash64(number) % 5000) AS k, to_low_cardinality(to_string(number % 100)) AS l, [number, number % 3] AS a,
			(number, to_string(number)) AS t, map_cast('a', number) AS m, to_decimal64(number, 3) AS d, to_float64(number) / 3 AS f, number
			FROM numbers(300000) ORDER BY k DESC NULLS LAST, l, number`,
		settings: sort,
	},
	{
		name: "sort: constants and nan",
		sql: "SELECT 'c' AS c, 1 AS one, if(number % 5 = 0, nan, number % 1000 / 3) AS f, number FROM numbers(400000) ORDER BY c, f NULLS FIRST, number",
		settings: sort,
	},
	{
		name: "sort: limit",
		sql: "SELECT city_hash64(number) AS h, number FROM numbers(1000000) ORDER BY h LIMIT 100000, 50000",
		settings: sort,
	},
	{ name: "sort: small limit", sql: "SELECT city_hash64(number) AS h FROM numbers(1000000) ORDER BY h LIMIT 10", settings: sort },
	{ name: "sort: limit by", sql: "SELECT number % 1000 AS a, number FROM numbers(500000) ORDER BY a, number LIMIT 2 BY a", settings: sort },
	{
		name: "sort: small blocks",
		sql: "SELECT city_hash64(number) AS h FROM numbers(300000) ORDER BY h",
		settings: sort.map((s) => ({ ...s, max_block_size: 1000 })),
	},
	{
		name: "sort: window",
		sql: "SELECT number % 100 AS p, sum(number) OVER (PARTITION BY p ORDER BY number) AS s FROM numbers(200000)",
		settings: sort,
	},
	{
		name: "group: numbers",
		sql: "SELECT number * 7919 AS k, count() AS c, sum(number) AS s FROM numbers(700000) GROUP BY k",
		settings: group,
	},
	{
		name: "group: groups that come again",
		sql: "SELECT number % 250000 AS k, count(), sum(number), avg(number), min(number), max(number) FROM numbers(1000000) GROUP BY k",
		settings: group,
	},
	{
		name: "group: order of rows",
		sql: "SELECT number % 250000 AS k, any(number), any_last(number), group_array(number) FROM numbers(1000000) GROUP BY k",
		settings: group.slice(0, 1),
	},
	{
		name: "group: texts",
		sql: "SELECT to_string(number % 250000) AS k, count(), max(to_string(number)) FROM numbers(700000) GROUP BY k",
		settings: group,
	},
	{
		name: "group: longer texts",
		sql: "SELECT concat(repeat('abc', number % 20), to_string(number % 250000)) AS k, count() FROM numbers(700000) GROUP BY k",
		settings: group,
	},
	{
		name: "group: small numbers",
		sql: "SELECT to_uint32(number % 250000) AS k, to_int64(k) AS i, count() FROM numbers(700000) GROUP BY k, i",
		settings: group,
	},
	{ name: "group: 128 bits", sql: "SELECT number AS a, number % 3 AS b, count() FROM numbers(300000) GROUP BY a, b", settings: group },
	{
		name: "group: 256 bits",
		sql: "SELECT number AS a, number % 3 AS b, number % 5 AS c, count() FROM numbers(300000) GROUP BY a, b, c",
		settings: group,
	},
	{
		name: "group: nullable number",
		sql: "SELECT if(number % 100 = 0, null, number % 250000) AS k, count(), sum(number) FROM numbers(700000) GROUP BY k",
		settings: group,
	},
	{
		name: "group: nullable text",
		sql: "SELECT if(number % 100 = 0, null, to_string(number % 250000)) AS k, count() FROM numbers(700000) GROUP BY k",
		settings: group,
	},
	{
		name: "group: nullable keys",
		sql: "SELECT if(number % 100 = 0, null, number % 250000) AS k, number % 2 AS b, count() FROM numbers(700000) GROUP BY k, b",
		settings: group,
	},
	{
		name: "group: low_cardinality",
		sql: "SELECT to_low_cardinality(to_string(number % 250000)) AS k, count() FROM numbers(700000) GROUP BY k",
		settings: group,
	},
	{
		name: "group: number with a dictionary",
		sql: "SELECT to_low_cardinality(number % 250000) AS k, count() FROM numbers(700000) GROUP BY k",
		settings: group,
	},
	{
		name: "group: serialized",
		sql: "SELECT to_string(number % 250000) AS k, number % 2 AS b, count() FROM numbers(700000) GROUP BY k, b",
		settings: group,
	},
	{
		name: "group: fixed_string",
		sql: "SELECT to_fixed_string(to_string(number % 250000), 8) AS k, count() FROM numbers(700000) GROUP BY k",
		settings: group,
	},
	{
		name: "group: large states",
		sql: "SELECT number % 200000 AS k, array_sort(group_array(number)), uniq(number), uniq_exact(to_string(number)), quantile(number), arg_max(to_string(number), number), array_sort(group_uniq_array(number % 3)) FROM numbers(600000) GROUP BY k",
		settings: group,
	},
	{
		name: "group: states",
		sql: "SELECT k, finalize_aggregation(s) FROM (SELECT number % 150000 AS k, sum_state(number) AS s FROM numbers(400000) GROUP BY k)",
		settings: group,
	},
	{
		name: "group: totals",
		sql: "SELECT number % 250000 AS k, count(), sum(number) FROM numbers(700000) GROUP BY k WITH TOTALS",
		settings: group,
	},
	{
		name: "group: rows beyond the limit",
		sql: "SELECT number % 250000 AS k, count(), sum(number) FROM numbers(700000) GROUP BY k WITH TOTALS",
		settings: [group[0]!, group[2]!].map((s) => ({
			...s,
			max_rows_to_group_by: 150_000,
			group_by_overflow_mode: "any",
			totals_mode: "after_having_inclusive",
		})),
	},
	{
		name: "group: limit any",
		sql: "SELECT number % 250000 AS k, count() FROM numbers(700000) GROUP BY k",
		settings: group.map((s) => ({ ...s, max_rows_to_group_by: 150_000, group_by_overflow_mode: "any" })),
	},
	{
		name: "group: limit break",
		sql: "SELECT number % 250000 AS k, count() FROM numbers(700000) GROUP BY k",
		settings: group.map((s) => ({ ...s, max_rows_to_group_by: 150_000, group_by_overflow_mode: "break" })),
	},
	{
		name: "group: rollup",
		sql: "SELECT number % 150000 AS a, number % 2 AS b, count(), sum(number) FROM numbers(500000) GROUP BY ROLLUP(a, b)",
		settings: group,
	},
	{
		name: "group: cube",
		sql: "SELECT number % 150000 AS a, number % 2 AS b, count() FROM numbers(500000) GROUP BY CUBE(a, b)",
		settings: group,
	},
	{
		name: "group: grouping sets",
		sql: "SELECT number % 150000 AS a, number % 120000 AS b, count() FROM numbers(500000) GROUP BY GROUPING SETS ((a, b), (a), (b), ())",
		settings: group,
	},
	{
		name: "group: having, order, limit",
		sql: "SELECT number % 250000 AS k, count() AS c FROM numbers(700000) GROUP BY k HAVING c > 2 ORDER BY c DESC, k LIMIT 1000",
		settings: group,
	},
	{ name: "group: few groups", sql: "SELECT number % 1000 AS k, count() FROM numbers(700000) GROUP BY k", settings: group, inMemory: true },
	{
		name: "group: small key",
		sql: "SELECT to_uint16(number) AS k, count(), group_array(number) FROM numbers(700000) GROUP BY k",
		settings: group,
		inMemory: true,
	},
	{ name: "group: no keys", sql: "SELECT count(), group_uniq_array(number % 1000) FROM numbers(700000)", settings: group, inMemory: true },
	{
		name: "group: few groups with large states",
		sql: "SELECT to_uint64(number % 10) AS k, length(group_array(repeat('x', 100))) FROM numbers(1500000) GROUP BY k",
		settings: group,
	},
	{
		name: "group: own thresholds",
		sql: "SELECT to_uint32(number % 5000) AS k, count() FROM numbers(300000) GROUP BY k",
		settings: group.map((s) => ({ ...s, group_by_two_level_threshold: 100 })),
	},
	{
		name: "group: distinct inside",
		sql: "SELECT number % 150000 AS k, count_distinct(number % 7), sum_if(number, number % 2 = 0) FROM numbers(500000) GROUP BY k",
		settings: group,
	},
	{
		name: "group: blocks of 1000",
		sql: "SELECT number % 150000 AS k, count() FROM numbers(300000) GROUP BY k",
		settings: group.map((s) => ({ ...s, max_block_size: 1000 })),
	},
];

const authorization = `Basic ${btoa("proton:proton@t+")}`;

async function ask(server: string, sql: string, settings: SettingsOf = {}): Promise<string> {
	const query = new URLSearchParams({
		max_threads: "1",
		max_memory_usage: "0",
		collect_hash_table_stats_during_aggregation: "0",
		...Object.fromEntries(Object.entries(settings).map(([k, v]) => [k, String(v)])),
	});
	const response = await fetch(`${server}/?${query}`, { method: "POST", body: sql, headers: { authorization } });
	return response.text();
}

const events = [
	"ExternalSortWritePart",
	"ExternalSortMerge",
	"ExternalAggregationWritePart",
	"ExternalAggregationMerge",
	"ExternalJoinWritePart",
	"ExternalJoinMerge",
	"ExternalProcessingFilesTotal",
] as const;

async function counts(server: string): Promise<number[]> {
	const text = await ask(server, `SELECT event, value FROM system.events WHERE event LIKE 'External%'`);
	const values = new Map(text.split("\n").map((line) => line.split("\t") as [string, string]));
	return events.map((event) => Number(values.get(event) ?? 0));
}

async function run(server: string, sql: string, settings: SettingsOf): Promise<{ text: string; parts: number[]; seconds: number }> {
	const before = await counts(server);
	const start = performance.now();
	const text = await ask(server, sql, settings);
	const seconds = (performance.now() - start) / 1000;
	const after = await counts(server);
	return { text, seconds, parts: after.map((value, i) => value - before[i]!) };
}

const isSorted = (sql: string): string => createHash("md5").update(sql.split("\n").sort().join("\n")).digest("hex");

let bad = 0;
for (const { name, sql, settings, inMemory } of cases) {
	if (!name.includes(options.only!)) continue;
	for (const [i, some] of settings.entries()) {
		const query = inBlocks(sql);
		const [ours, real] = [await run(options.ours!, query, some), await run(options.real!, query, some)];
		const wrote = ours.parts.some((count) => count > 0);
		const problems: string[] = [];
		if (ours.text !== real.text) {
			const [a, b] = [ours.text.split("\n"), real.text.split("\n")];
			const line = a.findIndex((text, at) => text !== b[at]);
			const sameRows =
				isSorted(a.map((text) => text.split("\t").slice(0, -1).join("\t")).join("\n")) ===
				isSorted(b.map((text) => text.split("\t").slice(0, -1).join("\t")).join("\n"));
			// The order depends on when groups went to disk.
			if (!sameRows || String(ours.parts) === String(real.parts))
				problems.push(
					`${sameRows ? "another order or other blocks" : "other rows"}, ${a.length} and ${b.length} lines, first at ${line}: ${a[line]} | ${b[line]}`,
				);
		}
		if (name.startsWith("join") && String(ours.parts) !== String(real.parts)) problems.push("other files");
		if (i === 0 && !inMemory && !wrote) problems.push("nothing on disk");
		if (inMemory && wrote) problems.push("on disk");
		if (problems.length > 0) bad++;
		if (problems.length === 0 && !options.verbose) continue;
		const times = `${ours.seconds.toFixed(2)} s, ${real.seconds.toFixed(2)} s`;
		console.log(
			`${problems.length > 0 ? "BAD " : "ok  "} ${name} ${JSON.stringify(some)}: parts ${ours.parts} | ${real.parts}, ${times} ${problems.join("; ")}`,
		);
	}
}
console.log(bad === 0 ? "all the same" : `${bad} differ`);
