/** Compares the functions of numbers with a running Proton: `node conformance/numbers.ts [group…]`. */
import "../src/functions/core/index.ts";
import "../src/functions/numbers/index.ts";
import { type CompareOptions, column, constant, FunctionComparer, type Input, randomColumn } from "./functions.ts";
import { random } from "./random-values.ts";

const comparer = new FunctionComparer();
const compare = comparer.compare.bind(comparer);
const rows = 100;

const integers = ["int8", "int16", "int32", "int64", "int128", "int256", "uint8", "uint16", "uint32", "uint64", "uint128", "uint256"];
const floats = ["float32", "float64"];
const decimals = ["decimal(9, 2)", "decimal(9, 9)", "decimal(18, 3)", "decimal(18, 0)", "decimal(38, 10)", "decimal(76, 20)"];
const numbers = ["bool", ...integers, ...floats];
const strange = [
	"string",
	"fixed_string(3)",
	"date",
	"datetime('UTC')",
	"datetime64(3)",
	"uuid",
	"ipv4",
	"ipv6",
	"array(int8)",
	"enum8('a' = 1)",
];
const wrapped = ["nullable(int32)", "low_cardinality(int32)", "low_cardinality(nullable(float64))", "nullable(decimal(9, 2))"];

/** One call for each type that there is, and one with constants. */
async function everyType(name: string, more: readonly Input[] = [], options: CompareOptions = {}): Promise<void> {
	for (const type of [...numbers, ...decimals, ...wrapped]) await compare(name, [randomColumn(type, rows), ...more], options);
	for (const type of strange) await compare(name, [randomColumn(type, 1), ...more], options);
	for (const sql of ["7", "-7", "2.5", "null", "nan", "(1, 'a')", "interval 3 day", "'x'"])
		await compare(name, [constant(sql), ...more], options);
}

const small = () => Array.from({ length: rows }, () => String(Math.fround((Math.random() * 2 - 1) * 10 ** (random(5) - 2))));

const groups: Record<string, () => Promise<void>> = {
	async unary() {
		const names = ["negate", "abs", "sign", "bit_not", "bit_count", "round_to_exp2", "int_exp10", "round_age", "round_duration"];
		for (const name of [...names, "__bit_swap_last_two", "__bit_wrapper_func"]) {
			await everyType(name);
			await compare(name, []);
			await compare(name, [constant("1"), constant("1")]);
		}
		for (const name of ["int_exp2", "int_exp10", "factorial"]) {
			for (const type of numbers) {
				const values = Array.from({ length: rows }, () => String(random(name === "factorial" ? 21 : 64)));
				await compare(name, [{ type, values: type === "bool" ? ["true", "false"] : values }]);
				await compare(name, [{ type, values: type.startsWith("u") || type === "bool" ? ["1"] : ["-1", "-5"] }]);
			}
			await compare(name, [constant("21")]);
		}
	},

	async round() {
		const names = ["round", "round_bankers", "floor", "ceil", "trunc"];
		for (const name of names) {
			await everyType(name);
			for (const type of [...numbers, ...wrapped.slice(0, 3)]) {
				for (const digits of [-19, -18, -10, -5, -3, -2, -1, 1, 2, 5, 19, -20, 20]) {
					await compare(name, [randomColumn(type, rows), constant(String(digits))], { errorRows: 1 });
				}
			}
			for (const type of decimals) {
				const [precision, scale] = /(\d+), (\d+)/.exec(type)!.slice(1).map(Number) as [number, number];
				for (let i = 0; i < 6; i++) {
					// More digits than Proton has powers of ten make it crash.
					await compare(name, [randomColumn(type, rows), constant(String(scale - random(precision + 1)))]);
				}
				await compare(name, [randomColumn(type, rows), constant("1")]);
			}
			for (const digits of [
				"1.5",
				"'a'",
				"null",
				"true",
				"1::int128",
				"1::decimal(9, 2)",
				"40000",
				"-40000",
				"1::nullable(uint8)",
				"number",
			]) {
				if (digits !== "number") await compare(name, [constant("1.55"), constant(digits)]);
			}
			await compare(name, [constant("1.55"), randomColumn("int8", 1)]);
			await compare(name, []);
			await compare(name, [constant("1"), constant("1"), constant("1")]);
		}
	},

	async math() {
		const tolerance = { tolerance: 1e-9 };
		const names = [
			"sqrt",
			"cbrt",
			"exp",
			"exp2",
			"exp10",
			"log",
			"ln",
			"log2",
			"log10",
			"log1p",
			"sigmoid",
			"sin",
			"cos",
			"tan",
			"asin",
			"acos",
		];
		names.push("atan", "sinh", "cosh", "tanh", "asinh", "acosh", "atanh", "degrees", "radians", "erf", "erfc", "lgamma", "tgamma");
		for (const name of names) {
			await everyType(name, [], tolerance);
			await compare(name, [column("float64", small())], tolerance);
			await compare(name, [column("float32", small())], tolerance);
			await compare(name, []);
		}
		for (const name of ["pow", "power", "atan2", "hypot"]) {
			await everyType(name, [constant("2")], tolerance);
			await everyType(name, [randomColumn("float32", rows)], tolerance);
			for (const type of [...numbers, ...decimals]) await compare(name, [column("float64", small()), randomColumn(type, rows)], tolerance);
			await compare(name, [column("float64", small()), column("float64", small())], tolerance);
			await compare(name, [constant("2")]);
		}
		for (const name of ["pi", "e"]) {
			await compare(name, []);
			await compare(name, [constant("1")]);
		}
	},

	async round_down() {
		const bounds = [
			"[1]",
			"[1, 2, 10]",
			"[100, 5, 5, 1, 1000]",
			"[-5, 0, 7]",
			"[0.5, 1, 2.5]",
			"range(50)",
			"[1::decimal(9, 2), 2]",
			"[true]",
		];
		for (const type of [...numbers, ...decimals, ...wrapped]) {
			for (const list of bounds) await compare("round_down", [randomColumn(type, rows), constant(list)], { errorRows: 1 });
		}
		for (const list of ["[]", "1", "['a']", "[1, null]", "[]::array(uint8)"]) await compare("round_down", [constant("5"), constant(list)]);
		for (const type of strange) await compare("round_down", [randomColumn(type, 1), constant("[1]")]);
	},
};

const chosen = process.argv.slice(2);
for (const [name, run] of Object.entries(groups)) {
	if (chosen.length > 0 && !chosen.includes(name)) continue;
	console.log(name);
	await run();
}
comparer.report();
