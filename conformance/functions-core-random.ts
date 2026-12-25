/**
 * Random expressions of the core functions, nested in each other, that run here and on a real Proton:
 *
 *     node --experimental-strip-types conformance/functions-core-random.ts [queries] [seed]
 */
import { compareRandom, type Random } from "./random-queries.ts";

type Kind = "number" | "decimal" | "truth" | "text" | "time";

const columns: Readonly<Record<Kind, Readonly<Record<string, string>>>> = {
	number: {
		i8: "to_int8(number * 37 - 100)",
		u8: "to_uint8(number * 29)",
		i16: "to_int16(number * 3001 - 20000)",
		u16: "to_uint16(number * 6007)",
		i32: "to_int32((number - 9) * 200000001)",
		u32: "to_uint32(number * 400000003)",
		i64: "to_int64(number - 7) * 900000000000000001",
		u64: "number * 1800000000000000003",
		i128: "to_int128(number - 5) * to_int128('12345678901234567890123')",
		u256: "to_uint256(number) * to_uint128('98765432109876543210987654321')",
		f32: "to_float32(number - 8) / 3",
		f64: "(number - 10) * 1234.5678",
		n32: "if(number % 3 = 0, null, to_int32(number) - 6)",
		n64: "if(number % 4 = 1, null, number / 7)",
		lc: "cast(number % 5, 'low_cardinality(uint16)')",
	},
	decimal: {
		d9: "to_decimal32(number / 3 - 2, 3)",
		d18: "to_decimal64(number * 12.345, 5)",
		d38: "to_decimal128(number - 6, 12)",
		d76: "to_decimal256(number * 7, 20)",
		nd: "if(number % 3 = 1, null, to_decimal64(number, 2))",
	},
	truth: { b: "number % 2 = 0", nb: "if(number % 5 = 2, null, number > 9)" },
	text: {
		s: "to_string(number * 13 - 60)",
		w: "if(number % 4 = 0, '', if(number % 4 = 1, 'abc', if(number % 4 = 2, '2021-03-04 05:06:07', '-12.5e1')))",
		fs: "cast(to_string(number), 'fixed_string(4)')",
		ns: "if(number % 3 = 0, null, to_string(number))",
		ls: "cast(to_string(number % 4), 'low_cardinality(string)')",
	},
	time: {
		dd: "to_date(number * 777)",
		dw: "to_date32(to_int32(number) * 3333 - 20000)",
		dt: "to_datetime(number * 123456789, 'UTC')",
		dm: "to_datetime64(number * 98765432.125, 3, 'UTC')",
		nt: "if(number % 4 = 3, null, to_datetime(number * 1000, 'UTC'))",
	},
};

const numberTypes = "int8 uint8 int16 uint16 int32 uint32 int64 uint64 int128 uint128 int256 uint256 float32 float64".split(" ");
const literals: Readonly<Record<Kind, readonly string[]>> = {
	number: [
		"0",
		"1",
		"-1",
		"2",
		"3",
		"7",
		"10",
		"255",
		"-128",
		"1000",
		"65536",
		"3000000000",
		"-9000000000",
		"0.5",
		"-2.75",
		"1e10",
		"null",
	],
	decimal: ["to_decimal32(1.5, 2)", "to_decimal64(-3, 4)", "to_decimal128('12.345', 6)", "to_decimal256(100, 10)"],
	truth: ["true", "false", "null"],
	text: ["''", "'1'", "'-5'", "'12.5'", "'abc'", "'2020-02-29'", "'nan'", "' 7'", "'true'"],
	time: ["to_date('2020-02-29')", "to_date32('1925-01-01')", "to_datetime('2021-01-01 00:00:00', 'UTC')", "to_datetime64(1e9, 6, 'UTC')"],
};
const kinds = Object.keys(columns) as Kind[];

/** An expression whose value is of a kind, more or less: conversions are not looked after. */
function expression(random: Random, kind: Kind, depth: number): string {
	const inner = (other: Kind = kind) => expression(random, other, depth - 1);
	if (depth === 0 || random.once(6)) {
		return random.once(4) ? random.pick(literals[kind]) : random.pick(Object.keys(columns[kind]));
	}
	const any = () => inner(random.pick(kinds));
	const common: (() => string)[] = [
		() => `if(${inner("truth")}, ${inner()}, ${inner()})`,
		() => `multi_if(${inner("truth")}, ${inner()}, ${inner("truth")}, ${inner()}, ${inner()})`,
		() => `coalesce(${inner()}, ${inner()})`,
		() => `if_null(${inner()}, ${inner()})`,
		() => `null_if(${inner()}, ${inner()})`,
		() => `assume_not_null(${inner()})`,
		() => `to_nullable(${inner()})`,
		() => `materialize(${inner()})`,
	];
	const own: Readonly<Record<Kind, readonly (() => string)[]>> = {
		number: [
			() => `(${inner()} ${random.pick(["+", "-", "*", "/", "%"])} ${inner()})`,
			() => `(${inner()} ${random.pick(["+", "-", "*"])} ${inner()})`,
			() => `(${inner()} + ${inner("truth")})`,
			() => `(${inner("time")} - ${inner("time")})`,
			() => `${random.pick(["int_div", "int_div_or_zero", "modulo_or_zero", "positive_modulo"])}(${inner()}, ${inner()})`,
			() => `to_${random.pick(numberTypes)}(${any()})`,
			() => `to_${random.pick(numberTypes)}_or_${random.pick(["null", "zero"])}(to_string(${any()}))`,
			() => `cast(${any()}, '${random.pick(numberTypes)}')`,
			() => `cast(${inner()}, 'nullable(${random.pick(numberTypes)})')`,
			() => `accurate_cast_or_null(${inner()}, '${random.pick(numberTypes)}')`,
		],
		decimal: [
			() => `(${inner()} ${random.pick(["+", "-", "*", "/"])} ${inner()})`,
			() => `(${inner()} ${random.pick(["+", "-", "*", "/"])} ${inner("number")})`,
			() => `to_decimal${random.pick([32, 64, 128, 256])}(${inner(random.pick(["number", "decimal", "text"]))}, ${random.below(8)})`,
			() => `cast(${any()}, 'decimal(${random.pick([9, 18, 38, 76])}, ${random.below(9)})')`,
			() => `to_decimal${random.pick([32, 64, 128])}_or_${random.pick(["null", "zero"])}(to_string(${any()}), ${random.below(8)})`,
		],
		truth: [
			...kinds.map((other) => () => `(${inner(other)} ${random.pick(["=", "!=", "<", "<=", ">", ">="])} ${inner(other)})`),
			() => `(${inner("decimal")} ${random.pick(["=", "<", ">="])} ${inner("number")})`,
			() => `(${inner()} ${random.pick(["and", "or"])} ${inner()})`,
			() => `(${inner()} and ${inner()} and ${inner("number")})`,
			() => `xor(${inner()}, ${inner()})`,
			() => `not(${inner()})`,
			() => `${random.pick(["is_null", "is_not_null"])}(${any()})`,
		],
		text: [
			() => `to_string(${any()})`,
			() => `cast(${any()}, 'string')`,
			() =>
				`cast(${inner()}, '${random.pick(["nullable(string)", "low_cardinality(string)", "fixed_string(20)", "low_cardinality(nullable(string))"])}')`,
			() => `to_fixed_string(to_string(${any()}), 40)`,
		],
		time: [
			() => `(${inner()} ${random.pick(["+", "-"])} ${random.pick(Object.keys(columns.number).slice(0, 8))})`,
			() => `${random.pick(["to_date", "to_date32", "to_datetime"])}(${inner(random.pick(["number", "time", "text"]))})`,
			() => `to_datetime64(${inner(random.pick(["number", "time", "decimal"]))}, ${random.below(10)}, 'UTC')`,
			() => `cast(${inner()}, '${random.pick(["date", "date32", "datetime(\\'UTC\\')", "datetime64(4, \\'UTC\\')", "nullable(date)"])}')`,
			() => `${random.pick(["to_date", "to_datetime"])}_or_${random.pick(["null", "zero"])}(${inner("text")})`,
		],
	};
	return random.once(3) ? random.pick(common)() : random.pick(own[kind])();
}

const source = kinds.flatMap((kind) => Object.entries(columns[kind]).map(([name, sql]) => `${sql} AS ${name}`)).join(", ");

await compareRandom((random) => {
	const value = expression(random, random.pick(kinds), 1 + random.below(3));
	const filter = random.once(4) ? ` WHERE ${expression(random, "truth", 1)}` : "";
	return {
		sql: `SELECT number, ${value} AS value, to_type_name(value) FROM (SELECT number, ${source} FROM numbers(20))${filter} ORDER BY number`,
		settings: { allow_suspicious_low_cardinality_types: "1" },
	};
});
