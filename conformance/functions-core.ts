/** Compares the core functions with a running Proton. Arguments pick groups by name; without any, all of them run. */
import "../src/functions/core/index.ts";
import { column, constant, FunctionComparer, type Input } from "./functions.ts";

const comparer = new FunctionComparer(Number(process.env["SHOW"] ?? 40));

/** Edge values of the types, as SQL literals. */
const edges: Record<string, readonly string[]> = {
	bool: ["true", "false"],
	uint8: ["0", "1", "7", "200", "255"],
	uint16: ["0", "1", "300", "65535"],
	uint32: ["0", "1", "3", "4000000000", "4294967295"],
	uint64: ["0", "1", "5", "9223372036854775808", "18446744073709551615"],
	uint128: ["0", "1", "5", "340282366920938463463374607431768211455"],
	uint256: ["0", "1", "5", "115792089237316195423570985008687907853269984665640564039457584007913129639935"],
	int8: ["0", "1", "-1", "-7", "127", "-128"],
	int16: ["0", "1", "-1", "300", "-32768", "32767"],
	int32: ["0", "1", "-1", "-5", "2147483647", "-2147483648"],
	int64: ["0", "1", "-1", "-5", "9223372036854775807", "-9223372036854775808"],
	int128: ["0", "1", "-1", "-5", "170141183460469231731687303715884105727", "-170141183460469231731687303715884105728"],
	int256: ["0", "1", "-1", "-5", "57896044618658097711785492504343953926634992332820282019728792003956564819967"],
	float32: ["0", "1", "-1", "0.10000000149011612", "-2.5", "1.7014118346046923e38", "nan", "inf", "-inf"],
	float64: ["0", "-0.0", "1", "-1", "0.1", "-2.5", "1e300", "nan", "inf", "-inf"],
	date: ["1970-01-01", "2020-02-29", "2149-06-06"],
	date32: ["1900-01-01", "1970-01-01", "2020-02-29", "2299-12-31"],
	datetime: ["1970-01-01 00:00:00", "2020-02-29 00:00:00", "2020-02-29 12:34:56", "2106-02-07 06:28:15"],
	"datetime64(3)": [
		"1900-01-01 00:00:00.001",
		"1970-01-01 00:00:00",
		"2020-02-29 00:00:00",
		"2020-02-29 12:34:56.000",
		"2020-02-29 12:34:56.789",
	],
	string: ["", "a", "ab", "abc", "1", "1.5", "-1", "2020-02-29", "2020-02-29 12:34:56"],
	"fixed_string(3)": ["", "a", "ab", "abc", "1"],
	"fixed_string(16)": ["", "abc", "1", "2020-02-29"],
	uuid: ["00000000-0000-0000-0000-000000000000", "61f0c404-5cb3-11e7-907b-a6006ad3dba0", "ffffffff-ffff-ffff-ffff-ffffffffffff"],
	ipv4: ["0.0.0.0", "127.0.0.1", "255.255.255.255"],
	ipv6: ["::", "::ffff:127.0.0.1", "ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff"],
	"enum8('a' = 1, 'b' = -2, '' = 0)": ["a", "b", ""],
	"nullable(uint8)": ["0", "1", "NULL"],
	"nullable(string)": ["", "a", "1", "NULL"],
	"low_cardinality(string)": ["", "a", "ab", "1"],
	"decimal(9, 2)": ["0", "1", "-1", "2.5", "-9999999.99"],
	"decimal(18, 4)": ["0", "1", "-1", "2.5", "99999999999999.9999"],
	"decimal(38, 10)": ["0", "1", "-1", "2.5", "1234567890123456789012345678.0123456789"],
	"decimal(76, 5)": ["0", "1", "-1", "2.5", "-123456789012345678901234567890123.12345"],
};

const types = Object.keys(edges);
const numbers = types.slice(0, types.indexOf("date"));
const decimals = Object.keys(edges).filter((type) => type.startsWith("decimal"));

/** Text is the only form that all values can be given in without loss. */
const literal = (value: string) => (value === "NULL" ? "NULL" : `'${value}'`);
const literals = (type: string) => edges[type]!.map(literal);

const castTo = (value: string, type: string) => constant(`CAST(${literal(value)}, '${type.replaceAll("'", "\\'")}')`);

/** All pairs of the values of two types. */
function pairs(left: string, right: string): Input[] {
	const a = literals(left);
	const b = literals(right);
	return [
		column(
			left,
			a.flatMap((value) => b.map(() => value)),
		),
		column(
			right,
			a.flatMap(() => b),
		),
	];
}

/** Compares all pairs of values of all pairs of types: columns with columns, and columns with some constants. */
async function allPairs(names: readonly string[], lefts: readonly string[], rights: readonly string[], constants = true): Promise<void> {
	for (const name of names) {
		for (const left of lefts) {
			await Promise.all(
				rights.map(async (right) => {
					await comparer.compare(name, pairs(left, right));
					if (!constants) return;
					const some = edges[right]!.slice(0, 5).map((value) => castTo(value, right));
					for (const value of some) await comparer.compare(name, [column(left, literals(left)), value]);
					await comparer.compare(name, [castTo(edges[left]!.at(-1)!, left), column(right, literals(right))]);
				}),
			);
		}
	}
}

const groups: Record<string, () => Promise<void>> = {
	async arithmetic() {
		await allPairs(["plus", "minus", "multiply", "divide", "int_div", "int_div_or_zero", "int_div_or_null"], numbers, numbers);
		await allPairs(["modulo", "modulo_or_zero", "modulo_or_null", "positive_modulo", "modulo_legacy", "divide_or_null"], numbers, numbers);
	},
	async decimals() {
		const names = ["plus", "minus", "multiply", "divide", "int_div", "int_div_or_zero"];
		await allPairs(names, decimals, decimals);
		await allPairs(names, decimals, numbers);
		await allPairs(names, numbers, decimals);
	},
	async comparison() {
		await allPairs(["equals", "less", "greater_or_equals"], types, types);
		await allPairs(["not_equals", "greater", "less_or_equals"], numbers, numbers);
	},
	async logic() {
		await allPairs(["and", "or", "xor"], [...numbers, "nullable(uint8)"], [...numbers, "nullable(uint8)", "string"]);
		for (const type of types) await comparer.compare("not", [column(type, literals(type))]);
	},
};

const chosen = process.argv.slice(2);
for (const [name, run] of Object.entries(groups)) {
	if (chosen.length > 0 && !chosen.includes(name)) continue;
	console.log(name);
	await run();
}
comparer.report();
