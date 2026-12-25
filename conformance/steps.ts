/**
 * Compares random queries with GROUP BY, ORDER BY, DISTINCT, LIMIT and set operations with those of a real Proton, with the order of the
 * rows: `node conformance/steps.ts [count] [seed]`. Give a server of your own in PROTON_URL.
 */
import { compareRandom, type Random } from "./random-queries.ts";

const keyTypes = [
	"uint8",
	"int8",
	"uint16",
	"int32",
	"uint64",
	"int128",
	"uint256",
	"float32",
	"float64",
	"decimal(10, 2)",
	"decimal(38, 3)",
	"date",
	"datetime('UTC')",
	"datetime64(3, 'UTC')",
	"bool",
	"string",
	"fixed_string(4)",
	"fixed_string(20)",
	"low_cardinality(string)",
	"low_cardinality(uint16)",
	"nullable(int32)",
	"nullable(string)",
	"nullable(float64)",
	"low_cardinality(nullable(string))",
	"uuid",
	"ipv4",
	"tuple(uint8, string)",
	"array(uint16)",
	"map(string, uint16)",
];

/** A key with about `count` different values. */
function key(type: string, factor: number, count: number): string {
	const value = `(number * ${factor}) % ${count}`;
	const nullable = (text: string): string => `if(number % ${factor + 2} = 0, null, ${text})::${type}`;
	if (type.includes("nullable")) return nullable(type.includes("string") ? `to_string(${value})` : value);
	if (type.includes("string)")) {
		if (type.startsWith("tuple")) return `(${value}, to_string(number % 3))::${type}`;
		return `to_string(${value})::${type}`;
	}
	if (type.includes("string") && !type.startsWith("map")) return `to_string(${value})::${type}`;
	if (type === "uuid") return `to_uuid(concat('00000000-0000-0000-000', to_string(number % 7), '-', lpad(to_string(${value}), 12, '0')))`;
	if (type === "ipv4") return `to_ipv4(concat('10.0.', to_string((${value}) % 7), '.', to_string((${value}) % 256)))`;
	if (type === "bool") return `(${value}) % 2 = 0`;
	if (type.startsWith("array")) return `[${value}, number % 2]::${type}`;
	if (type.startsWith("map")) return `map_cast('a', (${value})::uint16)`;
	if (type.startsWith("float")) return `((${value}) - 5)::${type} / 4`;
	if (/^int/.test(type)) return `((${value}) - 20)::${type}`;
	return `(${value})::${type}`;
}

const aggregates = [
	"count()",
	"sum(v)",
	"min(v)",
	"max(t)",
	"any(v)",
	"any_last(v)",
	"avg(v)",
	"uniq_exact(t)",
	"group_array(v)",
	"count_if(v > 50)",
	"arg_max(t, v)",
	"count(n)",
	"sum(n)",
];

interface Source {
	readonly sql: string;
	readonly keys: readonly string[];
}

function source(random: Random): Source {
	const rows = random.pick([0, 1, 30, 1000, 5000]);
	const types = [random.pick(keyTypes), random.pick(keyTypes), random.pick(["uint8", "string", "uint32"])];
	const counts = types.map(() => random.pick([2, 10, 300, 3000]));
	const factors = [7, 11, 13];
	const keys = types.map((type, i) => `${key(type, factors[i]!, counts[i]!)} AS k${i + 1}`);
	const values = "number * 7919 % 1009 AS v, to_string(number % 37) AS t, if(number % 5 = 0, null, number) AS n, number AS id";
	return { sql: `(SELECT ${keys.join(", ")}, ${values} FROM numbers(${rows}))`, keys: ["k1", "k2", "k3"] };
}

const direction = (random: Random): string => random.pick(["", " DESC", " ASC NULLS FIRST", " DESC NULLS LAST", " DESC NULLS FIRST"]);

function some<T>(random: Random, list: readonly T[], most = list.length): T[] {
	const start = random.below(list.length);
	return Array.from({ length: 1 + random.below(most) }, (_, i) => list[(start + i) % list.length]!);
}

function order(random: Random, names: readonly string[]): string {
	const limit = random.pick(["", "", "", " LIMIT 10", " LIMIT 5, 20", " LIMIT 1000", " LIMIT 3 WITH TIES", " OFFSET 7"]);
	return ` ORDER BY ${names.map((name) => name + direction(random)).join(", ")}${limit}`;
}

function grouped(random: Random): string {
	const { sql, keys } = source(random);
	const used = some(random, keys);
	const kind = random.below(8);
	const list = used.join(", ");
	const groupBy =
		kind === 0
			? `ROLLUP(${list})`
			: kind === 1
				? `CUBE(${list})`
				: kind === 2
					? `GROUPING SETS ((${list}), (${used[0]}), ())`
					: `${list}${kind === 3 ? " WITH TOTALS" : ""}`;
	const having = random.below(5) === 0 ? " HAVING count() > 1" : "";
	const calls = some(random, aggregates, 3).map((call, i) => `${call} AS a${i}`);
	const ending = random.below(3) === 0 ? order(random, some(random, [...used, "a0"])) : random.pick(["", "", " LIMIT 7", " LIMIT 1 BY a0"]);
	return `SELECT ${list}, ${calls.join(", ")} FROM ${sql} GROUP BY ${groupBy}${having}${ending}`;
}

function sorted(random: Random): string {
	const { sql, keys } = source(random);
	const names = some(random, keys);
	const by = random.below(5) === 0 ? ` LIMIT 2 BY ${random.pick(keys)}` : "";
	const ordered = order(random, names);
	const at = ordered.indexOf(" LIMIT");
	return `SELECT ${names.join(", ")}, id FROM ${sql}${by && at >= 0 ? ordered.slice(0, at) + by + ordered.slice(at) : ordered + (ordered.includes("OFFSET") ? "" : by)}`;
}

function distinct(random: Random): string {
	const { sql, keys } = source(random);
	const names = some(random, keys);
	return `SELECT DISTINCT ${names.join(", ")} FROM ${sql}${random.pick(["", "", " LIMIT 5", ` ORDER BY ${names[0]}`, ` ORDER BY ${names[0]} LIMIT 4`])}`;
}

function combined(random: Random): string {
	const [left, right] = [source(random), source(random)];
	const type = random.pick(["uint16", "string", "nullable(string)", "int64"]);
	const side = ({ sql }: Source): string => `SELECT k3::string::${type} AS a, (id % 3)::uint8 AS b FROM ${sql} WHERE k3::string != ''`;
	const operator = random.pick(["UNION ALL", "UNION DISTINCT", "INTERSECT", "EXCEPT"]);
	return `${side(left)} ${operator} ${side(right)}`;
}

await compareRandom((random) => {
	const make = random.pick([grouped, grouped, sorted, sorted, distinct, combined]);
	const settings: Record<string, string> = {
		max_threads: "1",
		collect_hash_table_stats_during_aggregation: "0",
		max_block_size: random.pick(["100", "1000", "65409"]),
	};
	if (random.below(6) === 0) settings.group_by_two_level_threshold = "100";
	if (random.below(6) === 0) settings.max_bytes_before_remerge_sort = "10000";
	if (random.below(8) === 0) settings.extremes = "1";
	return { sql: make(random), settings };
});
