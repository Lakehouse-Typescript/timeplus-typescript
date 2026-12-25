/**
 * Compares random joins with those of a real Proton, with the order of the rows: `node conformance/joins.ts [count] [seed]`.
 * Give a server of your own in PROTON_URL.
 */
import { compareRandom, type Random } from "./random-queries.ts";

const keyTypes = [
	"uint8",
	"uint16",
	"int32",
	"uint64",
	"int128",
	"float64",
	"decimal(10, 2)",
	"datetime('UTC')",
	"string",
	"fixed_string(4)",
	"low_cardinality(string)",
	"low_cardinality(uint16)",
	"nullable(int32)",
	"nullable(string)",
	"low_cardinality(nullable(string))",
	"tuple",
	"array",
];

/** A key with `count` different values. */
function key(type: string, factor: number, count: number, nullEvery: number): string {
	const value = `(number * ${factor}) % ${count}`;
	if (type === "tuple") return `(${value}, 'a')`;
	if (type === "array") return `[${value}]`;
	const text = /string/.test(type) ? `to_string(${value})` : value;
	return type.includes("nullable") ? `if(number % ${nullEvery} = 0, null, ${text})::${type}` : `(${text})::${type}`;
}

const kinds = {
	hash: ["", "LEFT", "RIGHT", "FULL", "ANY", "ANY LEFT", "ANY RIGHT", "SEMI LEFT", "SEMI RIGHT", "ANTI LEFT", "ANTI RIGHT"],
	partial_merge: ["", "LEFT", "RIGHT", "FULL", "ANY", "ANY LEFT", "SEMI LEFT"],
	full_sorting_merge: ["", "LEFT", "RIGHT", "FULL", "ANY", "ANY LEFT", "ANY RIGHT"],
};

function join(random: Random): string {
	const pick = <T>(list: readonly T[]): T => random.pick(list);
	const algorithm = pick(["hash", "partial_merge", "full_sorting_merge"] as const);
	const type = pick(keyTypes);
	// Proton makes chunks with columns of different sizes for rows with a null.
	const kind = pick(kinds[algorithm].filter((name) => name !== "ANTI LEFT" || !type.includes("nullable")));
	const [leftRows, rightRows] = [pick([10, 300, 2500]), pick([10, 400, 3000])];
	const [leftKeys, rightKeys] = [pick([5, 30, 300]), pick([7, 40, 400])];
	const twoKeys = random.below(4) === 0;
	const side = (name: string, factor: number, count: number, rows: number): string =>
		`(SELECT ${key(type, factor, count, factor + 2)} AS ${name}k, to_string(number % ${factor - 3}) AS ${name}s, number AS ${name}n FROM numbers(${rows}))`;
	const on = twoKeys ? "l.lk = r.rk AND l.ls = r.rs" : "l.lk = r.rk";
	const blockSize = pick([100, 700, 65409]);
	// With smaller parts of the result, Proton gives rows of `LEFT` and `FULL` more than once, or an error.
	const part = algorithm === "partial_merge" && kind !== "" ? 65536 : pick([1000, 65536]);
	// Proton refuses keys with a dictionary here, since only one side becomes nullable.
	const useNulls = random.below(4) === 0 && !(algorithm === "full_sorting_merge" && type.startsWith("low_cardinality"));
	return (
		`SELECT lk, ls, ln, rk, rs, rn FROM ${side("l", 7, leftKeys, leftRows)} AS l ${kind} JOIN ${side("r", 11, rightKeys, rightRows)} AS r ON ${on} ` +
		`SETTINGS join_algorithm = '${algorithm}', max_block_size = ${blockSize}, max_joined_block_size_rows = ${part}, join_use_nulls = ${useNulls ? 1 : 0}`
	);
}

await compareRandom((random) => ({ sql: join(random), settings: { max_threads: "1" } }));
