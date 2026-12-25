/** Compares the functions of numbers with a running Proton: `node conformance/numbers.ts [group…]`. */
import "../src/functions/core/index.ts";
import "../src/functions/numbers/index.ts";
import { type CompareOptions, column, constant, FunctionComparer, type Input, randomColumn } from "./functions.ts";
import { pick, random } from "./random-values.ts";

const comparer = new FunctionComparer();
const compare = comparer.compare.bind(comparer);
const rows = 50;
/** Part of the pairs of types to try, for a quick look: `SHARE=0.1`. */
const share = Number(process.env.SHARE ?? 1);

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

const everything = [...numbers, "decimal(9, 2)", "decimal(38, 10)", ...wrapped, "date", "ipv4", "ipv6"];

const fives: Record<string, string> = {
	bool: "true",
	ipv4: "'0.0.0.5'",
	ipv6: "'::5'",
	date: "'1970-01-06'",
	uuid: "'00000000-0000-0000-0000-000000000005'",
	"array(int8)": "[5]",
	"fixed_string(3)": "'5'",
	"decimal(9, 9)": "0.5",
	"datetime('UTC')": "'1970-01-01 00:00:05'",
	"datetime64(3)": "'2020-01-01 00:00:05.5'",
};
const fiveOf = (type: string) => constant(`${fives[type] ?? "5"}::${type}`);

/** All pairs of types: two columns, and a column with a constant on each side. */
async function everyPair(name: string, all: readonly string[], options: CompareOptions = {}): Promise<void> {
	for (const left of all) {
		const rights = all.filter(() => Math.random() < share);
		await Promise.all(
			rights.map(async (right) => {
				await compare(name, [randomColumn(left, rows), randomColumn(right, rows)], options);
				if (random(3) === 0) await compare(name, [randomColumn(left, rows), fiveOf(right)], options);
				if (random(3) === 0) await compare(name, [fiveOf(left), randomColumn(right, rows)], options);
			}),
		);
		await compare(name, [randomColumn(left, rows), constant("null")], options);
		await compare(name, [randomColumn(left, rows), constant("'a'")], options);
	}
}

const randomText = (length: number): string =>
	`'${Array.from({ length }, () => `\\x${random(256).toString(16).padStart(2, "0")}`).join("")}'`;

async function stringShifts(name: string): Promise<void> {
	const lengths = { string: [1, 4, 30], "fixed_string(1)": [1], "fixed_string(5)": [5] };
	for (const [type, sizes] of Object.entries(lengths)) {
		const three = constant(`'abc'::${type.replace(/\d/, "3")}`);
		await compare(name, [three, randomColumn("uint8", rows)]);
		await compare(name, [three, constant("9")]);
		await compare(name, [randomColumn(type, rows), constant("-1")]);
		for (const length of sizes) {
			for (const right of ["uint8", "int8", "uint32", "int64", "float32", "uint128"]) {
				const texts = Array.from({ length: rows }, () => randomText(type === "string" ? random(length + 1) : length));
				const counts = Array.from({ length: rows }, () => String(random(right === "int8" ? 100 : length * 8 + 9)));
				await compare(name, [column(type, texts), column(right, counts)]);
				await compare(name, [column(type, texts), constant(`${counts[0]}::${right}`)]);
			}
		}
	}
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

	async bits() {
		for (const name of ["bit_and", "bit_or", "bit_xor", "bit_hamming_distance", "__bit_bool_mask_and", "__bit_bool_mask_or"]) {
			await everyPair(name, everything);
			await compare(name, []);
			await compare(name, [column("fixed_string(3)", ["'abc'", "'\\0\\x80z'"]), column("fixed_string(3)", ["'fff'", "'\\x7f\\xff '"])]);
			await compare(name, [randomColumn("fixed_string(20)", rows), randomColumn("fixed_string(20)", rows)]);
			await compare(name, [randomColumn("fixed_string(20)", rows), constant("'abcdefghijklmnopqrst'::fixed_string(20)")]);
			await compare(name, [constant("'ab'::fixed_string(2)"), constant("'cd'::fixed_string(2)")]);
			await compare(name, [constant("'ab'::fixed_string(2)"), constant("'cde'::fixed_string(3)")]);
		}
	},

	async shifts() {
		// By more bits than there are, the result depends on the place of the row in Proton; wide numbers would make it write over its own memory.
		for (const name of ["bit_shift_left", "bit_shift_right", "bit_rotate_left", "bit_rotate_right", "bit_test"]) {
			for (const left of [...everything, ...strange]) {
				const width = left === "bool" ? 8 : Number(/^u?int(\d+)/.exec(left)?.[1] ?? 8);
				const calls = everything
					.filter(() => Math.random() < share)
					.map((right) => {
						const counts = Array.from({ length: rows }, () => String(random(right === "bool" ? 2 : Math.min(width, 100)) || 1));
						const wrap: Record<string, (count: string) => string> = {
							bool: (count) => (count === "0" ? "false" : "true"),
							ipv4: (count) => `'0.0.0.${count}'`,
							ipv6: (count) => `'::${count}'`,
							date: (count) => `to_date(${count})`,
						};
						return compare(name, [randomColumn(left, rows), column(right, counts.map(wrap[right] ?? String))]);
					});
				// Proton shifts by all bits when it rotates by 0, which gives different results for the same numbers.
				const constants = [name === "bit_rotate_left" ? "2" : "0", "1", String(width - 1)].map((count) =>
					compare(name, [randomColumn(left, rows), constant(count)]),
				);
				const large = width > 64 ? [] : ["8", "31", "33", "65", "100", "200", "-1", "-7", "1000"];
				await Promise.all([...calls, ...constants, ...large.map((count) => compare(name, [randomColumn(left, 1), constant(count)]))]);
			}
			await stringShifts(name);
		}
	},

	async bit_tests() {
		for (const name of ["bit_test_all", "bit_test_any"]) {
			await everyPair(name, everything);
			await compare(name, []);
			await compare(name, [constant("1")]);
			for (const type of integers) {
				const places = () =>
					column(
						"uint8",
						Array.from({ length: rows }, () => String(random(70))),
					);
				await compare(name, [randomColumn(type, rows), places(), places()]);
				await compare(name, [randomColumn(type, rows), places(), constant("3"), constant("300")]);
				await compare(name, [randomColumn(type, rows), constant("0"), constant("7")]);
				await compare(name, [randomColumn(type, rows), constant("1"), constant("-1")]);
				await compare(name, [constant(`to_${type}(-1)`), constant("0"), constant("7")]);
				await compare(name, [constant(`100::${type}`), constant("5"), places()]);
			}
		}
	},

	async bit_slice() {
		await compare("bit_slice", []);
		await compare("bit_slice", [constant("'a'")]);
		await compare("bit_slice", [constant("'a'"), constant("1"), constant("1"), constant("1")]);
		await everyType("bit_slice", [constant("1")]);
		for (const type of everything) {
			await compare("bit_slice", [constant("'Hello'"), randomColumn(type, rows)]);
			await compare("bit_slice", [constant("'Hello'"), constant("3"), randomColumn(type, rows)]);
		}
		for (const [type, length] of [
			["string", 5],
			["string", 1],
			["fixed_string(5)", 5],
			["fixed_string(1)", 1],
		] as const) {
			const texts = () =>
				column(
					type,
					Array.from({ length: rows }, () => randomText(type === "string" ? random(length + 1) : length)),
				);
			const near = () => String(random(length * 16 + 10) - length * 8 - 5);
			const nearColumn = () => column("int16", Array.from({ length: rows }, near));
			for (let i = 0; i < 60; i++) {
				await compare("bit_slice", [texts(), constant(near())]);
				await compare("bit_slice", [texts(), nearColumn()]);
				await compare("bit_slice", [texts(), constant(near()), constant(near())]);
				await compare("bit_slice", [texts(), nearColumn(), nearColumn()]);
				await compare("bit_slice", [texts(), constant(near()), nearColumn()]);
				await compare("bit_slice", [texts(), nearColumn(), constant(near())]);
				await compare("bit_slice", [constant(`${randomText(length)}::${type}`), constant(near()), constant(near())]);
			}
		}
	},

	async least_greatest() {
		const everyKind = [...everything, ...decimals, "string", "fixed_string(3)", "datetime('UTC')", "datetime64(3)", "uuid", "array(int8)"];
		for (const name of ["least", "greatest"]) {
			await everyPair(name, everyKind);
			await compare(name, []);
			for (const type of [...everyKind, ...strange]) {
				await compare(name, [randomColumn(type, rows)]);
				await compare(name, [randomColumn(type, rows), randomColumn(type, rows), randomColumn(type, rows)]);
			}
			for (let i = 0; i < 100 * share; i++) {
				const picked = Array.from({ length: 3 + random(3) }, () => randomColumn(pick(random(2) ? numbers : everyKind), rows));
				await compare(name, picked);
			}
			for (const type of [
				"enum8('a' = 1, 'b' = -2)",
				"low_cardinality(string)",
				"tuple(int8, string)",

				"nullable(string)",
			]) {
				await compare(name, [randomColumn(type, rows), randomColumn(type, rows)]);
			}
		}
	},

	async pairs() {
		for (const name of ["gcd", "lcm", "max2", "min2"]) await everyPair(name, everything);
		for (const name of ["gcd", "lcm"]) {
			for (const [left, right] of [
				["int64", "int64"],
				["uint64", "uint32"],
				["int32", "uint32"],
				["int128", "int64"],
				["int16", "uint8"],
			] as const) {
				const near = () =>
					Array.from({ length: rows }, () => String((1 + random(300)) * 2 ** random(6) * (right.startsWith("u") ? 1 : -1)));
				const small = near()
					.map((value) => value.replace("-", ""))
					.map((value) => String(Math.min(255, Number(value))));
				await compare(name, [column(left, small), column(right, small.toReversed())]);
				await compare(name, [
					column(
						left,
						near().map((value) => value.replace("-", "")),
					),
					column(right, small),
				]);
			}
			await compare(name, [constant("to_int8(-128)"), constant("to_int8(-1)")]);
			await compare(name, [constant("to_int64(-1)"), constant("to_int64('-9223372036854775808')")]);
		}
	},

	async float_checks() {
		for (const name of ["is_nan", "is_finite", "is_infinite"]) {
			await everyType(name);
			await compare(name, []);
		}
		await everyPair("if_not_finite", [...everything, "string"]);
		await compare("if_not_finite", [constant("1")]);
	},

	async decimal_arithmetic() {
		for (const name of ["multiply_decimal", "divide_decimal"]) {
			for (const left of decimals) {
				for (const right of decimals) {
					const scale = () => constant(String(random(77)));
					await compare(name, [randomColumn(left, rows), randomColumn(right, rows)]);
					await compare(name, [randomColumn(left, rows), randomColumn(right, rows), scale()]);
					await compare(name, [randomColumn(left, rows), randomColumn(right, 1), scale()]);
					await compare(name, [constant(`1.5::${left.replace("9, 9", "9, 1")}`), randomColumn(right, 10), scale()]);
				}
			}
			const one = constant("7::decimal(9, 1)");
			await compare(name, []);
			await compare(name, [one]);
			await compare(name, [one, one]);
			await compare(name, [constant("7::decimal(9, 0)"), constant("2::decimal(9, 0)")]);
			await compare(name, [one, constant("2")]);
			for (const digits of ["77", "1.5", "-1", "null", "'1'", "300", "76"]) await compare(name, [one, one, constant(digits)]);
			await compare(name, [one, one, randomColumn("uint8", 2)]);
			await compare(name, [randomColumn("nullable(decimal(9, 2))", rows), one]);
			await compare(name, [one, randomColumn("nullable(decimal(9, 2))", rows)]);
			await compare(name, [one, one, one, one]);
		}
	},

	async reinterpret() {
		const from = [
			...numbers,
			...decimals,
			...strange,
			...wrapped,
			"date32",
			"tuple(int8, int8)",
			"fixed_string(1)",
			"fixed_string(40)",
			"nullable(string)",
		];
		const to = [
			...numbers,
			"decimal(9, 2)",
			"decimal(18, 3)",
			"decimal(38, 10)",
			"decimal(76, 20)",
			...strange,
			"date32",
			"fixed_string(1)",
			"fixed_string(20)",
			"nullable(int8)",
		];
		for (const type of from) {
			const value = () => (type === "tuple(int8, int8)" ? constant("(1::int8, 2::int8)") : randomColumn(type, rows));
			await Promise.all([
				...to
					.filter(() => Math.random() < share)
					.map((name) => compare("reinterpret", [value(), constant(`'${name.replaceAll("'", "\\'")}'`)])),
				...[
					"uint8",
					"uint16",
					"int32",
					"int64",
					"uint128",
					"int256",
					"float32",
					"float64",
					"date",
					"datetime",
					"uuid",
					"string",
					"fixed_string",
				].map((name) => compare(`reinterpret_as_${name}`, [value()])),
			]);
		}
		for (const name of ["2", "null", "'foo'", "'int8 '", "'low_cardinality(int8)'", "''"])
			await compare("reinterpret", [constant("1"), constant(name)]);
		await compare("reinterpret", [constant("1"), randomColumn("string", 1)]);
		await compare("reinterpret", [constant("1")]);
		await compare("reinterpret_as_int8", []);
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
