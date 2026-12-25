/** Compares `ORDER BY … WITH FILL` with that of a running Proton: `node conformance/filling.ts [how many random queries] [seed]`. */
import { compareRandom, type Random } from "./random-queries.ts";

/** Expressions to fill, and how to write a value of the same type and a step. Values of `x` go from 0 to 40. */
interface Filled {
	readonly expression: string;
	readonly value: (at: number) => string;
	readonly steps: readonly string[];
	readonly isUnsigned?: boolean;
}

const plain = (at: number): string => String(at);
const small = ["1", "2", "3", "7"];
const days = [
	"1",
	"2",
	"5",
	"INTERVAL 1 DAY",
	"INTERVAL 1 WEEK",
	"INTERVAL 1 MONTH",
	"INTERVAL 3 DAY",
	"INTERVAL 12 HOUR",
	"INTERVAL 50 HOUR",
];
const columns: readonly Filled[] = [
	{ expression: "x", value: plain, steps: small, isUnsigned: true },
	{ expression: "to_uint8(x)", value: plain, steps: small, isUnsigned: true },
	{ expression: "to_int8(x - 10)", value: (at) => String(at - 10), steps: small },
	{ expression: "to_int64(x - 10)", value: (at) => String(at - 10), steps: small },
	{ expression: "to_int32(x)", value: plain, steps: [...small, "INTERVAL 1 DAY"] },
	{ expression: "to_int128(x)", value: plain, steps: small },
	{ expression: "to_float64(x) / 2", value: (at) => String(at / 2), steps: ["1", "0.5", "0.3", "2.5"] },
	{ expression: "to_float32(x) / 2", value: (at) => String(at / 2), steps: ["1", "0.5", "0.25"] },
	{ expression: "if(x % 5 = 0, null, to_int64(x))", value: plain, steps: small },
	{ expression: "to_date('2020-02-20') + x", value: (at) => `to_date('2020-02-20') + ${at}`, steps: days, isUnsigned: true },
	{ expression: "to_date32('1960-02-20') + x", value: (at) => `to_date32('1960-02-20') + ${at}`, steps: days },
	{
		expression: "to_datetime('2020-02-29 23:00:00', 'UTC') + x * 1000",
		value: (at) => `to_datetime('2020-02-29 23:00:00', 'UTC') + ${at * 1000}`,
		steps: ["500", "700", "INTERVAL 1 HOUR", "INTERVAL 13 MINUTE", "INTERVAL 1 DAY", "INTERVAL 1 YEAR"],
		isUnsigned: true,
	},
	{
		expression: "to_datetime64('2020-02-29 23:59:59.5', 3, 'Europe/Berlin') + x",
		value: (at) => `to_datetime64('2020-02-29 23:59:59.5', 3, 'Europe/Berlin') + ${at}`,
		steps: ["1", "2", "0.7", "INTERVAL 1 SECOND", "INTERVAL 700 MILLISECOND", "INTERVAL 1 MINUTE", "INTERVAL 1 MONTH"],
	},
	{ expression: "to_decimal(x, 2)", value: plain, steps: small },
	{ expression: "to_string(x)", value: plain, steps: small },
];

function filled(random: Random, name: string): { readonly column: string; readonly order: string } {
	const { expression, value, steps, isUnsigned } = random.pick(columns);
	const isDescending = random.once(3);
	const step = random.pick(steps);
	// Proton does not stop where unsigned numbers would fall below 0.
	const by = isDescending && isUnsigned ? steps[0]! : step;
	let order = `${name}${isDescending ? " DESC" : ""}${random.once(6) ? " NULLS FIRST" : ""} WITH FILL`;
	const [low, high] = [random.pick([0, 3, 15]), random.pick([15, 38, 41, 50])];
	const withStaleness = random.once(4);
	if (!withStaleness && random.once(2)) order += ` FROM ${value(isDescending ? high : low)}`;
	if (random.once(2)) order += ` TO ${value(isDescending ? low : high)}`;
	const sign = (text: string): string => (isDescending ? text.replace(/^(INTERVAL )?/, "$1-") : text);
	if (random.below(3) > 0 || isDescending) order += ` STEP ${sign(by)}`;
	// Hours added to a date give a number that is far away.
	const ages =
		isDescending && isUnsigned ? steps.slice(0, 1) : steps.filter((text) => !(expression.includes("to_date(") && text.endsWith("HOUR")));
	if (withStaleness) order += ` STALENESS ${sign(random.pick(ages))}`;
	return { column: `${expression} AS ${name}`, order };
}

const interpolations = [
	"",
	"",
	"INTERPOLATE",
	"INTERPOLATE (v)",
	"INTERPOLATE (v AS v + 1, s)",
	"INTERPOLATE (s AS concat(s, '.'))",
	"INTERPOLATE (v AS 7)",
];

await compareRandom((random) => {
	const rows = random.pick([0, 1, 5, 12]);
	const fills = Array.from({ length: random.pick([1, 1, 1, 2]) }, (_, i) => filled(random, `f${i}`));
	const prefix = random.pick(["", "", "p", "p DESC", "s"]);
	const source =
		`SELECT number * 7919 % 41 AS x, number % 3 AS p, substring('abcdefghij', number * 13 % 9 + 1, 1) AS s, number AS v ` +
		`FROM numbers(${rows})`;
	const order = [...(prefix ? [prefix] : []), ...fills.map((fill) => fill.order), ...(random.once(5) ? ["v"] : [])];
	let interpolation = random.pick(interpolations);
	if (prefix === "s" && interpolation.includes("s")) interpolation = random.once(4) ? interpolation : "";
	const limit = random.once(5) ? " LIMIT 7" : "";
	const sql = `SELECT ${fills.map(({ column }) => column).join(", ")}, p, s, v FROM (${source}) ORDER BY ${order.join(", ")} ${interpolation}${limit}`;
	const settings = {
		max_threads: "1",
		max_block_size: String(random.pick([3, 65409])),
		use_with_fill_by_sorting_prefix: random.once(3) ? "0" : "1",
		max_memory_usage: "300000000",
	};
	return { sql, settings };
});
