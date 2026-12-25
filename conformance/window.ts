/**
 * Compares window functions with those of a running Proton: `node conformance/window.ts [how many random queries] [seed]`. Use a server of
 * your own, as Proton can crash here.
 */
import { compareRandom, type Random } from "./random-queries.ts";

const values = [
	"n",
	"x",
	"f",
	"s",
	"u",
	"n % 5",
	"to_int32(x) - 50",
	"to_decimal(n, 2)",
	"to_uint8(x)",
	"to_datetime(n * 7)",
	"to_low_cardinality(s)",
];
const numbers = ["n", "x", "f", "n % 5", "to_int32(x) - 50", "to_uint8(x)", "to_float32(f)"];
const orders = ["n", "x", "x DESC", "f", "s", "u", "u DESC NULLS FIRST", "x, n", "s DESC, n", "to_int8(x)", "to_low_cardinality(s)"];
const rangeOrders = [
	"n",
	"x",
	"x DESC",
	"f",
	"f DESC",
	"to_int8(x)",
	"to_uint16(x) DESC",
	"to_float32(f)",
	"to_date(x)",
	"to_int128(x)",
	"to_uint64(18446744073709551500 + x)",
];

function call(random: Random): string {
	const pick = <T>(list: readonly T[]): T => random.pick(list);
	switch (random.below(9)) {
		case 0:
			return `${pick(["row_number", "rank", "dense_rank"])}()`;
		case 1:
		case 2: {
			const value = pick(values);
			const offset = pick(["", ", 1", ", 2", ", 0", ", x % 4", ", 30"]);
			return `${pick(["lag_in_frame", "lead_in_frame"])}(${value}${offset}${offset && random.below(3) === 0 ? `, ${value}` : ""})`;
		}
		case 3:
			return `nth_value(${pick(values)}, ${pick(["1", "2", "7", "x % 3 + 1"])})`;
		case 4:
			return `exponential_time_decayed_${pick(["sum", "max", "avg"])}(${pick([1, 10, 0.5])})(x, n)`;
		case 5:
			return pick(["count()", "count(u)", "exponential_time_decayed_count(5)(n)"]);
		case 6:
			return `${pick(["min", "max", "any", "any_last", "uniq", "uniq_exact", "group_array"])}(${pick(values)})`;
		case 7:
			return pick(["arg_min(s, x)", "arg_max(n, f)", "sum_if(x, n % 2 = 0)", "quantile_exact(0.5)(x)", "sum_or_null(u)"]);
		default:
			return `${pick(["sum", "avg", "var_pop", "stddev_samp", "sum_kahan"])}(${pick(numbers)})`;
	}
}

function bound(random: Random, isRange: boolean): number {
	return random.pick(isRange ? [0, 1, 2, 10, 50, 100] : [0, 1, 2, 3, 20, 40]);
}

function window(random: Random): string {
	const pick = <T>(list: readonly T[]): T => random.pick(list);
	const partition =
		random.below(2) === 0 ? `PARTITION BY ${pick(["n % 3", "x % 7", "s", "u", "n % 3, x % 2", "to_low_cardinality(s)"])} ` : "";
	const type = pick(["ROWS", "RANGE", "", ""]);
	if (type === "") return partition + (random.below(4) === 0 ? "" : `ORDER BY ${pick(orders)}`);
	const withOffset = random.below(3) > 0;
	const order = type === "RANGE" && withOffset ? `ORDER BY ${pick(rangeOrders)}` : random.below(4) === 0 ? "" : `ORDER BY ${pick(orders)}`;
	const isRange = type === "RANGE";
	const frame = withOffset
		? pick([
				`${bound(random, isRange)} PRECEDING`,
				`BETWEEN ${bound(random, isRange)} PRECEDING AND CURRENT ROW`,
				`BETWEEN ${bound(random, isRange)} PRECEDING AND ${bound(random, isRange)} FOLLOWING`,
				"BETWEEN 10 PRECEDING AND 2 PRECEDING",
				"BETWEEN 2 FOLLOWING AND 10 FOLLOWING",
				`BETWEEN CURRENT ROW AND ${bound(random, isRange)} FOLLOWING`,
				`BETWEEN UNBOUNDED PRECEDING AND ${bound(random, isRange)} PRECEDING`,
				`BETWEEN ${bound(random, isRange)} FOLLOWING AND UNBOUNDED FOLLOWING`,
			])
		: pick([
				"UNBOUNDED PRECEDING",
				"BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING",
				"BETWEEN CURRENT ROW AND UNBOUNDED FOLLOWING",
				"BETWEEN CURRENT ROW AND CURRENT ROW",
			]);
	return `${partition}${order} ${type} ${frame}`;
}

await compareRandom((random) => {
	const rows = random.pick([1, 20, 60, 200]);
	const calls = Array.from({ length: 1 + random.below(3) }, () => `${call(random)} OVER (${window(random)})`);
	const source =
		`SELECT number AS n, number * 7919 % 101 AS x, ((number * 31 % 17) - 5) / 4 AS f, substring('abcdefghij', number * 13 % 9 + 1, 2) AS s, ` +
		`if(number % 4 = 0, null, number % 6) AS u FROM numbers(${rows})`;
	// Proton reads freed memory if a function of this kind starts a partition with a new block.
	const blockSize = calls.some((text) => text.startsWith("exponential")) ? 65409 : random.pick([3, 16, 65409]);
	return { sql: `SELECT n, ${calls.join(", ")} FROM (${source})`, settings: { max_threads: "1", max_block_size: String(blockSize) } };
});
