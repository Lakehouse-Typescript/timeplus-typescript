/**
 * Compares random joins with those of a real Proton, with the order of the rows: `node conformance/joins.ts [count] [seed]`.
 * Give a server of your own in PROTON_URL. With `ALGORITHM=grace_hash`, `partial_merge` or `auto` there are only joins of that kind, and
 * limits so small that they use the disk. With `DISK=1` files are written here too, or else what they would hold stays in memory.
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
	"low_cardinality(nullable(uint16))",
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

const hashKinds = ["", "LEFT", "RIGHT", "FULL", "ANY", "ANY LEFT", "ANY RIGHT", "SEMI LEFT", "SEMI RIGHT", "ANTI LEFT", "ANTI RIGHT"];
const mergeKinds = ["", "LEFT", "RIGHT", "FULL", "ANY", "ANY LEFT", "SEMI LEFT"];
const kinds = {
	hash: hashKinds,
	grace_hash: hashKinds,
	partial_merge: mergeKinds,
	auto: mergeKinds,
	full_sorting_merge: ["", "LEFT", "RIGHT", "FULL", "ANY", "ANY LEFT", "ANY RIGHT"],
};

/** Small limits, and other settings that tell how the disk is used. */
function limits(random: Random, algorithm: string): string {
	const all =
		algorithm === "grace_hash"
			? { max_rows_in_join: [50, 300, 1000], max_bytes_in_join: [20_000, 100_000], grace_hash_join_initial_buckets: [1, 2, 4, 9] }
			: {
					max_rows_in_join: [20, 300, 1000],
					max_bytes_in_join: [1000, 10_000, 50_000],
					default_max_bytes_in_join: [5000, 20_000],
					partial_merge_join_rows_in_right_blocks: [10, 100, 1000],
					join_on_disk_max_files_to_merge: [2, 3, 5],
				};
	const some = Object.entries(all).filter(() => random.once(2));
	return some.map(([name, values]) => `, ${name} = ${random.pick(values)}`).join("");
}

const wanted = process.env.ALGORITHM as keyof typeof kinds | undefined;

function join(random: Random): string {
	const pick = <T>(list: readonly T[]): T => random.pick(list);
	const algorithm = pick(wanted ? [wanted] : (["hash", "partial_merge", "full_sorting_merge"] as const));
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
	const part = (algorithm === "partial_merge" || algorithm === "auto") && kind !== "" ? 65536 : pick([1000, 65536]);
	// If only one side becomes nullable, keys with a dictionary are refused by Proton here, or its zeros become nulls.
	const spoilsKeys = algorithm === "full_sorting_merge" || kind.includes("LEFT");
	const useNulls = random.below(4) === 0 && !(spoilsKeys && type.startsWith("low_cardinality"));
	return (
		`SELECT lk, ls, ln, rk, rs, rn FROM ${side("l", 7, leftKeys, leftRows)} AS l ${kind} JOIN ${side("r", 11, rightKeys, rightRows)} AS r ON ${on} ` +
		`SETTINGS join_algorithm = '${algorithm}', max_block_size = ${blockSize}, max_joined_block_size_rows = ${part}, join_use_nulls = ${useNulls ? 1 : 0}${wanted ? limits(random, algorithm) : ""}`
	);
}

await compareRandom((random) => ({ sql: join(random), settings: { max_threads: "1" } }));
