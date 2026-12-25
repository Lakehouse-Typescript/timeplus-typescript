/**
 * Compares window functions with those of a running Proton: `node conformance/window.ts [how many random queries] [seed]`. Use a server of
 * your own, as Proton can crash here.
 */
import { bytesToString, decodeUtf8, encodeUtf8 } from "../src/common/bstr.ts";
import { toDbError } from "../src/common/errors.ts";
import { runLocally } from "./local.ts";
import { reference } from "./reference.ts";

const count = Number(process.argv[2] ?? 200);
let state = Number(process.argv[3] ?? 1);
const random = (most: number): number => {
	state = (Math.imul(state, 1103515245) + 12345) >>> 0;
	return (state >>> 8) % most;
};
const pick = <T>(list: readonly T[]): T => list[random(list.length)]!;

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

function call(): string {
	switch (random(9)) {
		case 0:
			return `${pick(["row_number", "rank", "dense_rank"])}()`;
		case 1:
		case 2: {
			const value = pick(values);
			const offset = pick(["", ", 1", ", 2", ", 0", ", x % 4", ", 30"]);
			return `${pick(["lag_in_frame", "lead_in_frame"])}(${value}${offset}${offset && random(3) === 0 ? `, ${value}` : ""})`;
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

function bound(isRange: boolean): string {
	const offset = pick(isRange ? [0, 1, 2, 10, 50, 100] : [0, 1, 2, 3, 20, 40]);
	return `${offset}`;
}

function window(): string {
	const partition = random(2) === 0 ? `PARTITION BY ${pick(["n % 3", "x % 7", "s", "u", "n % 3, x % 2", "to_low_cardinality(s)"])} ` : "";
	const type = pick(["ROWS", "RANGE", "", ""]);
	if (type === "") return partition + (random(4) === 0 ? "" : `ORDER BY ${pick(orders)}`);
	const withOffset = random(3) > 0;
	const order = type === "RANGE" && withOffset ? `ORDER BY ${pick(rangeOrders)}` : random(4) === 0 ? "" : `ORDER BY ${pick(orders)}`;
	const isRange = type === "RANGE";
	const frame = withOffset
		? pick([
				`${bound(isRange)} PRECEDING`,
				`BETWEEN ${bound(isRange)} PRECEDING AND CURRENT ROW`,
				`BETWEEN ${bound(isRange)} PRECEDING AND ${bound(isRange)} FOLLOWING`,
				"BETWEEN 10 PRECEDING AND 2 PRECEDING",
				"BETWEEN 2 FOLLOWING AND 10 FOLLOWING",
				`BETWEEN CURRENT ROW AND ${bound(isRange)} FOLLOWING`,
				`BETWEEN UNBOUNDED PRECEDING AND ${bound(isRange)} PRECEDING`,
				`BETWEEN ${bound(isRange)} FOLLOWING AND UNBOUNDED FOLLOWING`,
			])
		: pick([
				"UNBOUNDED PRECEDING",
				"BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING",
				"BETWEEN CURRENT ROW AND UNBOUNDED FOLLOWING",
				"BETWEEN CURRENT ROW AND CURRENT ROW",
			]);
	return `${partition}${order} ${type} ${frame}`;
}

let same = 0;
let different = 0;
/** Queries with functions that are not here yet. */
let missing = 0;
for (let i = 0; i < count; i++) {
	const rows = pick([1, 20, 60, 200]);
	const calls = Array.from({ length: 1 + random(3) }, () => `${call()} OVER (${window()})`);
	const source =
		`SELECT number AS n, number * 7919 % 101 AS x, ((number * 31 % 17) - 5) / 4 AS f, substring('abcdefghij', number * 13 % 9 + 1, 2) AS s, ` +
		`if(number % 4 = 0, null, number % 6) AS u FROM numbers(${rows})`;
	const sql = `SELECT n, ${calls.join(", ")} FROM (${source})`;
	// Proton reads freed memory if a function of this kind starts a partition with a new block.
	const blockSize = calls.some((text) => text.startsWith("exponential")) ? 65409 : pick([3, 16, 65409]);
	const settings = { max_threads: "1", max_block_size: String(blockSize) };
	const theirs = await reference(sql, "TSV", settings);
	let ours: string;
	let code = 0;
	try {
		ours = decodeUtf8(bytesToString(await runLocally(encodeUtf8(sql), "TSV", settings)));
	} catch (error) {
		const failure = toDbError(error);
		code = failure.code;
		ours = `${decodeUtf8(failure.display())}\n${process.env.STACK ? (error as Error).stack : ""}\n`;
	}
	if (
		code === theirs.code &&
		(code === 0 ? ours === theirs.text : ours.split("\n")[0] === theirs.text.replace(" (version 3.0.33)", "").trimEnd())
	) {
		same++;
		continue;
	}
	if (ours.includes("Unknown") && theirs.code === 0) {
		missing++;
		continue;
	}
	different++;
	if (different > 12) continue;
	const [here, there] = [ours.split("\n"), theirs.text.split("\n")];
	const line = here.findIndex((text, row) => text !== there[row]);
	console.log(
		`-- ${sql}\n   ${JSON.stringify(settings)}; row ${line + 1}\n   here:   ${here[line]?.slice(0, 300)}\n   Proton: ${there[line]?.slice(0, 300)}`,
	);
}
console.log(`${same} are the same, ${different} differ, ${missing} cannot run here`);
