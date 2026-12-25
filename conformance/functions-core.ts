/** Compares the core functions with a running Proton. Arguments pick groups by name; without any, all of them run. */
import "../src/functions/core/index.ts";
import { column, constant, FunctionComparer, type Input } from "./functions.ts";

const comparer = new FunctionComparer(Number(process.env.SHOW ?? 40));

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
Object.assign(edges, {
	"nullable(nothing)": ["NULL"],
	"nullable(decimal(9, 2))": ["1.5", "NULL"],
	"nullable(datetime64(3))": ["2020-02-29 12:34:56.789", "NULL"],
	"low_cardinality(nullable(string))": ["", "a", "NULL"],
	"low_cardinality(uint16)": ["0", "1"],
	"array(uint8)": ["[]", "[1]"],
	"array(nullable(string))": ["[]", "['a',NULL]"],
	"array(array(int16))": ["[]", "[[-1],[]]"],
	"tuple(uint8, string)": ["(1,'a')", "(0,'')"],
	"tuple(a int16, b nullable(int8))": ["(1,NULL)", "(-300,1)"],
	"variant(string, uint8)": ["a", "1"],
	dynamic: ["a", "1"],
	json: ["{}", '{"a":1}'],
});
/** With types that arithmetic and casts are not tried on. */
const allTypes = Object.keys(edges);
const numbers = types.slice(0, types.indexOf("date"));
const decimals = Object.keys(edges).filter((type) => type.startsWith("decimal"));

/** Text is the only form that all values can be given in without loss. */
const quoted = (value: string) => `'${value.replaceAll("'", "\\'")}'`;
const literal = (value: string) => (value === "NULL" ? "NULL" : quoted(value));
const literals = (type: string) => edges[type]!.map(literal);

const castTo = (value: string, type: string) => constant(`CAST(${literal(value)}, '${type.replaceAll("'", "\\'")}')`);

/** Proton dies when it turns low_cardinality into ipv6, which the common type of such a pair makes it do. */
const kills = (left: string, right: string) => [left, right].includes("ipv6") && [left, right].some((type) => type.startsWith("low_"));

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
					if (kills(left, right)) return;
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

/** Compares conditions with results of two types: conditions that are constant or not or null, and results that are constant or not. */
async function conditions(left: string, right: string): Promise<void> {
	const [a, b] = pairs(left, right) as [Input, Input];
	const rows = edges[left]!.length * edges[right]!.length;
	const every = (values: readonly string[]) => Array.from({ length: rows }, (_, row) => values[row % values.length]!);
	// Proton drops conditions that are plain numbers before the types are known.
	const [yes, no] = [constant("1 = 1"), constant("1 = 0")];
	const x = castTo(edges[left]!.at(-1)!, left);
	const y = castTo(edges[right]!.at(-1)!, right);
	const mask = column("uint8", every(["1", "0", "0", "2", "1"]));
	const withNulls = column("nullable(uint8)", every(["1", "0", "NULL"]));
	for (const condition of [mask, withNulls, yes, no, constant("NULL")]) await comparer.compare("if", [condition, a, b]);
	await comparer.compare("if", [mask, x, b]);
	await comparer.compare("if", [mask, a, y]);
	await comparer.compare("if", [mask, x, y]);
	await comparer.compare("multi_if", [mask, a, withNulls, b, y]);
	await comparer.compare("multi_if", [withNulls, x, mask, y, a]);
	await comparer.compare("multi_if", [no, a, mask, b, constant("NULL")]);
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
	async conditions() {
		for (const left of allTypes) {
			await Promise.all(allTypes.map((right) => (kills(left, right) ? undefined : conditions(left, right))));
		}
		for (const type of allTypes) {
			const results = [constant("1"), constant("0")];
			await comparer.compare("if", [column(type, literals(type)), ...results]);
			await comparer.compare("multi_if", [column(type, literals(type)), ...results]);
			await comparer.compare("if", [castTo(edges[type]!.at(-1)!, type), ...results]);
		}
	},
	async nulls() {
		const singles = ["is_null", "is_not_null", "assume_not_null", "to_nullable", "is_nullable", "is_zero_or_null"];
		for (const type of allTypes) {
			for (const name of singles) {
				await comparer.compare(name, [column(type, literals(type))]);
				await comparer.compare(name, [castTo(edges[type]!.at(-1)!, type)]);
			}
		}
		await allPairs(["if_null", "coalesce", "null_if"], allTypes, allTypes);
	},
	async cast() {
		await casts("cast", types);
	},
	async nullableCast() {
		await casts("cast", types, (type) => (/^(array|tuple|map|variant|dynamic|low)/.test(type) ? type : `nullable(${type})`));
	},
	async accurateCast() {
		await casts("accurate_cast", types);
		await casts("accurate_cast_or_null", types);
	},
	async toTypes() {
		for (const type of [...types, "nullable(string)", "low_cardinality(nullable(string))"]) {
			const source = column(type, type.includes("string") && !type.includes("fixed") ? texts.map(quoted) : literals(type));
			// Reading ipv6 from low_cardinality breaks the memory of Proton, which crashes a little later.
			const names = type.startsWith("low") ? plainNames.filter((id) => id !== "ipv6") : plainNames;
			await Promise.all(names.map((id) => comparer.compare(`to_${id}`, [source])));
			await Promise.all(intervals.map((unit) => comparer.compare(`to_interval_${unit}`, [source])));
			await Promise.all(decimalNames.map((id) => comparer.compare(`to_${id}`, [source, constant("3")])));
			await Promise.all(["to_datetime64", "to_datetime"].map((name) => comparer.compare(name, [source, constant("3")])));
			await Promise.all(
				["to_date", "to_date32", "to_datetime", "to_unix_timestamp", "to_string"].map((name) =>
					comparer.compare(name, [source, constant("'Asia/Tokyo'")]),
				),
			);
			await comparer.compare("to_datetime64", [source, constant("6"), constant("'America/New_York'")]);
			await comparer.compare("to_fixed_string", [source, constant("20")]);
		}
		const times = column("datetime", literals("datetime"));
		await comparer.compare("to_string", [times, column("string", ["'UTC'", "'Asia/Tokyo'", "'UTC'", "'America/New_York'"])]);
	},
	async orZero() {
		for (const type of ["string", "nullable(string)", "fixed_string(16)", "low_cardinality(string)"]) {
			const known = type.startsWith("low") ? plainNames.filter((id) => id !== "ipv6") : plainNames;
			const source = column(type, type.includes("fixed") ? literals(type) : texts.map(quoted));
			for (const end of ["or_zero", "or_null"]) {
				const names = [...known.filter((id) => !/^(bool|string|int|float|datetime32|unix_timestamp)$/.test(id)), "datetime64"];
				await Promise.all(names.map((id) => comparer.compare(`to_${id}_${end}`, [source])));
				await Promise.all(
					[...decimalNames.slice(1), "datetime64"].map((id) => comparer.compare(`to_${id}_${end}`, [source, constant("3")])),
				);
				await comparer.compare(`to_datetime_${end}`, [source, constant("'Asia/Tokyo'")]);
			}
		}
	},
	async orDefault() {
		for (const type of types) {
			const source = column(type, type.includes("string") && !type.includes("fixed") ? texts.map(quoted) : literals(type));
			const names = plainNames.filter(
				(id) => !/^(bool|string|int|float|uint128|datetime32|unix_timestamp)$/.test(id) && !(id === "ipv6" && type.startsWith("low")),
			);
			await Promise.all(names.map((id) => comparer.compare(`to_${id}_or_default`, [source])));
			await Promise.all(
				[...decimalNames.slice(1), "datetime64"].map((id) => comparer.compare(`to_${id}_or_default`, [source, constant("3")])),
			);
			await comparer.compare("to_int8_or_default", [source, constant("to_int8(5)")]);
			await comparer.compare("to_date_or_default", [source, column("date", ["'2020-02-03'", "'2020-02-04'"])]);
		}
		await casts("accurate_cast_or_default", types);
	},
	async bestEffort() {
		const names = ["datetime", "datetime32", "datetime64"].flatMap((id) =>
			["", "_or_zero", "_or_null"].map((end) => `parse_${id}_best_effort${end}`),
		);
		names.push(...names.filter((name) => !name.includes("datetime32")).map((name) => name.replace("effort", "effort_us")));
		names[names.indexOf("parse_datetime64_best_effort_us_or_zero")] = "to_time";
		for (const type of ["string", "nullable(string)"]) {
			const source = column(type, texts.map(quoted));
			for (const name of names) {
				await comparer.compare(name, [source]);
				await comparer.compare(name, [source, constant("'Asia/Tokyo'")]);
				await comparer.compare(name, [source, constant("0")]);
				await comparer.compare(name, [source, constant("6")]);
				await comparer.compare(name, [source, constant("6"), constant("'Asia/Tokyo'")]);
			}
		}
	},
	async toErrors() {
		const all = [
			"to_int8",
			"to_string",
			"to_datetime",
			"to_datetime64",
			"to_decimal32",
			"to_decimal",
			"to_unix_timestamp",
			"to_date",
			"date",
			"to_interval_day",
		];
		all.push(
			"to_int8_or_null",
			"to_datetime_or_zero",
			"to_datetime64_or_null",
			"to_decimal64_or_zero",
			"to_date_or_null",
			"to_fixed_string",
			"to_bool",
			"to_time",
		);
		all.push("parse_datetime_best_effort", "parse_datetime64_best_effort", "parse_datetime32_best_effort_or_zero", "to_int8_or_default");
		all.push(
			"to_decimal128_or_default",
			"to_datetime_or_default",
			"to_datetime64_or_default",
			"accurate_cast_or_default",
			"cast",
			"accurate_cast",
		);
		const seconds = [
			"1",
			"-1",
			"0",
			"10",
			"40",
			"1.5",
			"''",
			"'UTC'",
			"'x'",
			"null",
			"to_nullable(1)",
			"to_nullable('UTC')",
			"materialize(1)",
			"materialize('UTC')",
			"[1]",
		];
		for (const name of all) {
			const given = (sql: string) => {
				const inner = /^materialize\((.*)\)$/.exec(sql)?.[1];
				return inner ? column(inner.startsWith("'") ? "string" : "uint8", [inner]) : constant(sql);
			};
			// Proton does not survive `to_time()`.
			if (name !== "to_time") await comparer.compare(name, []);
			for (const first of [
				"'2020-01-01 00:00:00'",
				"null",
				"to_nullable('5')",
				"5",
				"to_date('2020-01-01')",
				"[1]",
				"to_datetime('2020-01-01 00:00:00', 'UTC')",
				"1::dynamic",
			]) {
				await comparer.compare(name, [constant(first)]);
				await Promise.all(seconds.map((second) => comparer.compare(name, [constant(first), given(second)])));
				for (const third of ["'UTC'", "materialize('UTC')", "3", "to_int8(3)"])
					await Promise.all(["0", "3", "'UTC'"].map((second) => comparer.compare(name, [constant(first), constant(second), given(third)])));
				await comparer.compare(name, [constant(first), constant("1"), constant("'UTC'"), constant("4")]);
			}
		}
	},
};

/** The part of the names behind `to_`, for types that need nothing else to be known. */
const plainNames = [
	...["uint8", "uint16", "uint32", "uint64", "uint128", "uint256", "int8", "int16", "int32", "int64", "int128", "int256"],
	...[
		"float32",
		"float64",
		"date",
		"date32",
		"uuid",
		"ipv4",
		"ipv6",
		"bool",
		"string",
		"int",
		"float",
		"datetime",
		"datetime32",
		"unix_timestamp",
	],
];
const decimalNames = ["decimal", "decimal32", "decimal64", "decimal128", "decimal256"];
const intervals = ["nanosecond", "second", "day", "quarter"];

/** Text that casts read as numbers, dates and so on, or fail to. */
const texts = [
	...["0", "1", "-1", "+5", "007", " 1", "1 ", "12a", "300", "-129", "65536", "4294967296", "18446744073709551615", "18446744073709551616"],
	...["1.5", "-2.25", ".5", "1e3", "1e400", "nan", "NaN", "inf", "-Infinity", "0x10", "", "a", "true", "false", "True", "t", "yes"],
	...["2020-02-29", "2020-02-30", "2020-2-9", "20200229", "1969-12-31", "2300-01-01", "2020-02-29 12:34:56", "2020-02-29T12:34:56"],
	...["2020-02-29 12:34:56.789", "2020-02-29 12:34:56Z", "2020-02-29 12:34:56+02:00", "Feb 29 2020 1pm", "02/29/2020", "1582979696"],
	...["1582979696.789", "2020-02-29 25:00:00", "2020-02-29 12:34", "1.2.3.4", "1.2.3", "::1", "::ffff:1.2.3.4", "1.2.3.256"],
	...[
		"61f0c404-5cb3-11e7-907b-a6006ad3dba0",
		"61f0c4045cb311e7907ba6006ad3dba0",
		"61f0c404",
		"[1,2]",
		"[1,2",
		"[]",
		"(1,'b')",
		"[[1],[2]]",
	],
	...["{}", "NULL", "null", "\\\\N", "a\\tb", "123456789.123456789", "0.0000001", "99999999999999999999999999999999999999999"],
];

const targets = [
	...types.filter((type) => !/^(nullable|low_card)/.test(type)),
	...["interval_day", "interval_nanosecond", "array(uint8)", "tuple(uint8, string)", "tuple(a uint8, b string)", "map(string, uint8)"],
	...["variant(string, uint8)", "dynamic", "low_cardinality(string)", "low_cardinality(nullable(string))", "enum16('a' = 1, '1' = 2)"],
	...["datetime('Asia/Tokyo')", "datetime64(6, 'America/New_York')", "datetime64(0)", "array(array(string))", "decimal(5, 0)"],
];

/** Runs a function on the values of a type together: with a constant for the second argument. */
async function casts(name: string, sources: readonly string[], wrap = (type: string) => type): Promise<void> {
	for (const type of sources) {
		const values = type === "string" ? texts.map(quoted) : literals(type);
		await Promise.all(targets.map((target) => comparer.compare(name, [column(type, values), constant(quoted(wrap(target)))])));
	}
}

const chosen = process.argv.slice(2);
for (const [name, run] of Object.entries(groups)) {
	if (chosen.length > 0 && !chosen.includes(name)) continue;
	console.log(name);
	await run();
}
comparer.report();
