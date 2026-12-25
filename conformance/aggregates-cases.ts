/** What `aggregates.ts` runs: functions with parameters and expressions of `number` for their arguments. */

export interface Case {
	readonly name: string;
	readonly parameters?: string;
	/** SQL expressions of `number`. */
	readonly args: readonly string[];
	readonly rows?: number;
	/** How the rows are sorted before they are used. */
	readonly order?: string;
	readonly settings?: Record<string, string>;
	/** Do not compare the bytes of states, because they hold something random or bytes that are not set. */
	readonly anyState?: boolean;
	/** What Proton does not read of its own states. */
	readonly bytesLeft?: number;
	/** The function changes its state when it gives the result, so that a second one can differ, as in Proton. */
	readonly once?: boolean;
	/** Merging into an empty state gives something random in Proton. */
	readonly noMerge?: boolean;
	/** States cannot be written. */
	readonly noBytes?: boolean;
}

const hash = (salt: number): string => `city_hash64(number, ${salt})`;

function integer(type: string, limits: readonly [string, string], salt: number): string {
	const h = hash(salt);
	return `multi_if(${h} % 5 = 0, cast(${hash(salt + 100)} % 10, '${type}'), ${h} % 41 = 1, to_${type}('${limits[0]}'), ${h} % 43 = 1, to_${type}('${limits[1]}'), cast(${hash(salt + 200)}, '${type}'))`;
}

const signedLimits = (bits: number): [string, string] => [String(-(1n << BigInt(bits - 1))), String((1n << BigInt(bits - 1)) - 1n)];
const unsignedLimits = (bits: number): [string, string] => ["0", String((1n << BigInt(bits)) - 1n)];

function wideInteger(type: string, limits: readonly [string, string], salt: number): string {
	const h = hash(salt);
	const big = `to_${type}(${hash(salt + 200)}) * to_${type}(${hash(salt + 300)})`;
	return `multi_if(${h} % 5 = 0, to_${type}(${hash(salt + 100)} % 10), ${h} % 41 = 1, to_${type}('${limits[0]}'), ${h} % 43 = 1, to_${type}('${limits[1]}'), ${big})`;
}

function float(type: string, salt: number, odd: boolean): string {
	const h = hash(salt);
	const value = `cast((cast(${hash(salt + 100)} % 2000001, 'int64') - 1000000) / 997. * exp10(cast(${hash(salt + 200)} % 9, 'int32') - 4), '${type}')`;
	const strange = odd
		? `, ${h} % 31 = 1, cast(nan, '${type}'), ${h} % 37 = 1, cast(inf, '${type}'), ${h} % 59 = 1, cast(-inf, '${type}')`
		: "";
	return `multi_if(${h} % 5 = 0, cast(${hash(salt + 300)} % 5, '${type}')${strange}, ${value})`;
}

/** Expressions for values of each type. */
export const values: Record<string, (salt: number) => string> = {
	bool: (salt) => `${hash(salt)} % 3 = 0`,
	uint8: (salt) => integer("uint8", unsignedLimits(8), salt),
	uint16: (salt) => integer("uint16", unsignedLimits(16), salt),
	uint32: (salt) => integer("uint32", unsignedLimits(32), salt),
	uint64: (salt) => integer("uint64", unsignedLimits(64), salt),
	int8: (salt) => integer("int8", signedLimits(8), salt),
	int16: (salt) => integer("int16", signedLimits(16), salt),
	int32: (salt) => integer("int32", signedLimits(32), salt),
	int64: (salt) => integer("int64", signedLimits(64), salt),
	uint128: (salt) => wideInteger("uint128", unsignedLimits(128), salt),
	uint256: (salt) => wideInteger("uint256", unsignedLimits(256), salt),
	int128: (salt) => wideInteger("int128", signedLimits(128), salt),
	int256: (salt) => wideInteger("int256", signedLimits(256), salt),
	float32: (salt) => float("float32", salt, true),
	float64: (salt) => float("float64", salt, true),
	/** Without nan and inf. */
	real32: (salt) => float("float32", salt, false),
	real64: (salt) => float("float64", salt, false),
	/** Few different values. */
	small: (salt) => `cast(${hash(salt)} % 12, 'uint8')`,
	smallInt: (salt) => `cast(cast(${hash(salt)} % 12, 'int8') - 6, 'int32')`,
	decimal32: (salt) => `to_decimal32((cast(${hash(salt)} % 20001, 'int32') - 10000) / 100., 3)`,
	decimal64: (salt) => `to_decimal64((cast(${hash(salt)} % 2000001, 'int32') - 1000000) / 100., 4)`,
	decimal128: (salt) => `to_decimal128((cast(${hash(salt)} % 2000001, 'int32') - 1000000) / 100., 5)`,
	decimal256: (salt) => `to_decimal256((cast(${hash(salt)} % 2000001, 'int32') - 1000000) / 100., 6)`,
	date: (salt) => `to_date(cast(${hash(salt)} % 65536, 'uint16'))`,
	date32: (salt) => `to_date32(cast(${hash(salt)} % 140000, 'int32') - 20000)`,
	datetime: (salt) => `to_datetime(cast(${hash(salt)}, 'uint32'), 'UTC')`,
	datetime64: (salt) => `cast(cast(${hash(salt)} % 4000000000000, 'int64') / 1000., 'datetime64(3, \\'UTC\\')')`,
	enum8: (salt) => `cast(cast(${hash(salt)} % 4, 'int8'), 'enum8(\\'a\\' = 0, \\'b\\' = 1, \\'c\\' = 2, \\'d\\' = 3)')`,
	enum16: (salt) => `cast(cast(${hash(salt)} % 4, 'int16') * 300, 'enum16(\\'a\\' = 0, \\'b\\' = 300, \\'c\\' = 600, \\'d\\' = 900)')`,
	string: (salt) =>
		`multi_if(${hash(salt)} % 13 = 0, '', ${hash(salt)} % 2 = 0, to_string(${hash(salt + 100)} % 20), substring(hex(sip_hash128(number, ${salt})), 1, ${hash(salt + 200)} % 32))`,
	fixed_string: (salt) => `to_fixed_string(substring(hex(${hash(salt)} % 50), 11, 5), 5)`,
	uuid: (salt) => `reinterpret_as_uuid(sip_hash128(number % 50, ${salt}))`,
	ipv4: (salt) => `to_ipv4(cast(${hash(salt)}, 'uint32'))`,
	ipv6: (salt) => `to_ipv6(concat('::', hex(${hash(salt)} % 5000)))`,
	array: (salt) => `array_map(x -> cast(city_hash64(x, number, ${salt}) % 10, 'int32'), range(${hash(salt)} % 4))`,
	strings: (salt) => `array_map(x -> to_string(city_hash64(x, number, ${salt}) % 10), range(${hash(salt)} % 4))`,
	floats: (salt) => `array_map(x -> cast(city_hash64(x, number, ${salt}) % 100, 'float64') / 7, range(${hash(salt)} % 4))`,
	nullables: (salt) =>
		`array_map(x -> if(city_hash64(x, number, ${salt}) % 3 = 0, null, city_hash64(x, number) % 10), range(${hash(salt)} % 4))`,
	tuple: (salt) => `(cast(${hash(salt)} % 5, 'int32'), to_string(${hash(salt + 1)} % 5))`,
	map: (salt) => `map_cast(to_string(${hash(salt)} % 5), ${hash(salt + 1)} % 5)`,
};

const integers = ["uint8", "uint16", "uint32", "uint64", "int8", "int16", "int32", "int64", "uint128", "uint256", "int128", "int256"];
const floats = ["float32", "float64"];
const decimals = ["decimal32", "decimal64", "decimal128", "decimal256"];
const numbers = [...integers, ...floats];
const others = ["bool", "date", "date32", "datetime", "datetime64", "enum8", "enum16", "string", "fixed_string", "uuid", "ipv4", "ipv6"];
const nested = ["array", "strings", "nullables", "tuple", "map"];
const everything = [...numbers, ...decimals, ...others, ...nested];

const labels = new Map<string, string>();
/** A short name for an expression. */
export const labelOf = (expression: string): string => labels.get(expression) ?? expression;

function named(expression: string, label: string): string {
	labels.set(expression, label);
	return expression;
}

const v = (type: string, salt = 1): string => named(values[type]!(salt), `${type}#${salt}`);
export const nullable = (value: string, salt = 7): string =>
	named(`if(${hash(salt)} % 4 = 0, null, ${value})`, `nullable#${salt} ${labelOf(value)}`);
export const lowCardinality = (value: string): string => named(`to_low_cardinality(${value})`, `low_cardinality ${labelOf(value)}`);
const condition = named(`${hash(50)} % 3 = 0`, "condition");

function* unary(name: string, list: readonly string[], options: Partial<Case> = {}): Generator<Case> {
	for (const type of list) {
		yield { name, args: [v(type)], ...options };
		if (!nested.includes(type)) yield { name, args: [nullable(v(type))], ...options };
	}
	const [first] = list;
	yield { name, args: [v(first!)], rows: 0, ...options };
	yield { name, args: [nullable(v(first!))], rows: 0, ...options };
	yield { name, args: [v(first!)], rows: 3, ...options };
}

function* sums(): Generator<Case> {
	yield { name: "count", args: [] };
	yield* unary("count", ["int32", "string", "array"]);
	yield { name: "count", args: [v("int8"), v("int8")] };
	for (const name of ["sum", "sum_with_overflow", "avg", "sum_count", "sum_kahan"]) {
		yield* unary(name, everything);
		yield { name, args: [v("real64")], rows: 1000 };
		yield { name, args: [v("real32")], rows: 1000 };
		yield { name, args: [nullable(v("real64"))], rows: 1000 };
		yield { name, args: [nullable(v("real32"))], rows: 1000 };
		yield { name, args: [v("int8"), v("int8")] };
		yield { name, args: [] };
		yield { name, parameters: "1", args: [v("int8")] };
	}
	for (const name of ["group_bit_and", "group_bit_or", "group_bit_xor"]) yield* unary(name, everything);
	for (const value of [...numbers, ...decimals, "string"]) {
		for (const weight of ["uint8", "int32", "uint64", "int64", "real32", "real64", "decimal64", "int128", "string"]) {
			yield { name: "avg_weighted", args: [v(value), v(weight, 2)] };
			if (weight === "int32") yield { name: "avg_weighted", args: [nullable(v(value)), nullable(v(weight, 2), 8)] };
		}
	}
}

function* combinators(): Generator<Case> {
	for (const type of ["int32", "uint64", "real64", "real32", "decimal64", "int128"]) {
		for (const name of ["sum_if", "avg_if", "count_if", "sum_kahan_if", "sum_count_if"]) {
			for (const rows of [0, 5, 200, 1000]) {
				yield { name, args: [v(type), condition], rows };
				yield { name, args: [nullable(v(type)), condition], rows };
				yield { name, args: [v(type), nullable(condition, 9)], rows };
				yield { name, args: [nullable(v(type)), nullable(condition, 9)], rows };
			}
		}
		yield { name: "sum_or_null", args: [v(type)], rows: 0 };
		yield { name: "sum_or_null", args: [v(type)] };
		yield { name: "sum_or_default", args: [v(type)], rows: 0 };
		yield { name: "sum_or_null_if", args: [v(type), condition] };
		yield { name: "sum_or_null_if", args: [v(type), "0"] };
		yield { name: "sum_or_null", args: [nullable(v(type))] };
		yield { name: "sum_or_default", args: [nullable(v(type))] };
		yield { name: "avg_or_null_or_default", args: [v(type)] };
		yield { name: "sum_distinct", args: [v(type)] };
		yield { name: "sum_distinct", args: [nullable(v(type))] };
		yield { name: "avg_distinct", args: [v(type)], rows: 1000 };
		yield { name: "sum_resample", parameters: "1, 9, 2", args: [v(type), v("small", 5)] };
		yield { name: "sum_simple_state", args: [v(type)] };
		yield { name: "avg_time_weighted", args: [v(type), "to_datetime(number * 3, 'UTC')"] };
		yield { name: "avg_time_weighted", args: [nullable(v(type)), "to_datetime(number * 3, 'UTC')"] };
		yield { name: "avg_time_weighted", args: [v(type), "to_date(cast(number * 3, 'uint16'))", "to_date('2100-01-01')"] };
	}
	for (const type of ["array", "floats", "nullables"]) {
		for (const name of ["sum_array", "avg_array", "count_array", "sum_for_each", "count_for_each", "avg_for_each", "sum_or_null_for_each"])
			yield { name, args: [v(type)] };
		yield { name: "sum_array_if", args: [v(type), condition] };
		yield { name: "sum_if_array", args: [v(type), `array_map(x -> x > 3, ${v(type)})`] };
		yield { name: "sum_distinct_array", args: [v(type)] };
	}
	yield { name: "sum_array_array", args: [`[${v("array")}, ${v("array", 5)}]`] };
	yield { name: "sum_array", args: [v("int32")] };
	yield { name: "sum_for_each", args: [v("int32")] };
	yield { name: "avg_weighted_array", args: [v("array"), v("array", 3)] };
	for (const type of everything) {
		yield { name: "count_distinct", args: [v(type)], rows: 600 };
		if (!nested.includes(type)) yield { name: "count_distinct", args: [nullable(v(type))] };
	}
	yield { name: "count_distinct", args: [v("int32"), v("string")] };
	yield { name: "count_distinct", args: [nullable(v("small")), v("array")] };
	for (const key of [...integers, ...others].filter((type) => !["datetime64", "ipv6"].includes(type))) {
		yield { name: "sum_map", args: [`map_cast(${v(key)}, ${v("int32")}, ${v(key, 3)}, 1)`] };
	}
	for (const name of ["count_map", "avg_map", "sum_if_map", "min_map", "count_distinct_map"]) yield { name, args: [v("map")] };
	yield { name: "sum_map", args: [v("map"), v("map")] };
	yield { name: "sum_if_if", args: [v("int8"), "1", "1"] };
	yield { name: "sum_if", args: [v("int8"), v("int32")] };
	yield { name: "sum_if", args: [v("int8")] };
	yield { name: "sum_null", args: [v("int8")] };
	yield { name: "sum_time_weighted", args: [v("int8"), v("date")] };
	yield { name: "avg_time_weighted", args: [v("int8"), v("date")] };
	yield { name: "SUM_iF", args: [v("int8"), "1"] };
}

function* extremes(): Generator<Case> {
	for (const name of ["min", "max", "any", "any_last", "any_heavy", "single_value_or_null", "latest"]) {
		yield* unary(name, everything);
		yield { name, args: [v("floats")] };
		yield { name: `${name}_if`, args: [v("int32"), condition] };
		yield { name: `${name}_if`, args: [nullable(v("int64")), condition] };
		yield { name: `${name}_if`, args: [nullable(v("string")), condition] };
		yield { name, args: [v("small")] };
		yield { name, args: ["to_float64(5)"] };
		yield { name, args: ["'abc'"] };
		yield { name: `${name}_array`, args: [v("strings")] };
	}
	const types = ["int32", "uint64", "float32", "float64", "string", "decimal128", "date32", "array", "uuid", "tuple", "map", "decimal256"];
	for (const name of ["arg_min", "arg_max"]) {
		for (const argument of types) {
			for (const value of [...types, "small"]) {
				yield { name, args: [v(argument), v(value, 2)] };
				if (value === "small" || value === "string" || value === "float64" || value === "int64") {
					if (nested.includes(argument)) continue;
					yield { name, args: [v(argument), nullable(v(value, 2))] };
					yield { name, args: [nullable(v(argument)), v(value, 2)], rows: 199 };
					yield { name, args: [nullable(v(argument)), nullable(v(value, 2), 11)], rows: 199 };
					yield { name: `${name}_if`, args: [nullable(v(argument)), nullable(v(value, 2), 11), condition], rows: 199 };
				}
			}
		}
		yield { name, args: [v("int8")] };
	}
}

function* extremeRows(): Generator<Case> {
	for (const name of ["min_k", "max_k"]) {
		for (const parameters of ["1", "3", "20"]) {
			for (const type of everything) yield { name, parameters, args: [v(type)] };
			yield { name, parameters, args: [v("small"), v("string"), v("uint64")] };
			yield { name, parameters, args: [`(${v("small")}, ${v("string")})`, v("fixed_string")] };
			yield { name, parameters, args: [nullable(v("small")), v("string")] };
		}
		yield { name, parameters: "3", args: [v("int32")], rows: 0 };
		for (const parameters of ["0", "-1", "'a'", "1.9", "1, 2"]) yield { name, parameters, args: [v("int32")] };
		yield { name, args: [] };
	}
}

function* groupArrays(): Generator<Case> {
	for (const name of ["group_array", "group_uniq_array"]) {
		yield* unary(name, everything);
		for (const type of everything) yield { name, parameters: "5", args: [v(type)] };
		yield { name, args: [v("small")], rows: 3000 };
		yield { name, args: [v("uint64")], rows: 3000 };
		yield { name, args: [v("string")], rows: 3000 };
	}
	for (const type of everything) {
		const bytesLeft = 8;
		yield { name: "group_array_last", parameters: "5", args: [v(type)] };
		yield { name: "group_array_last", parameters: "50", args: [v(type)] };
		yield {
			name: "group_array_last",
			parameters: "3",
			args: [v(type)],
			rows: 0,
			bytesLeft: /int|float|^date$|datetime$|bool|enum/.test(type) ? 0 : bytesLeft,
		};
		for (const parameters of ["5, 123456", "50, 7", "100, 18446744073709551615"])
			yield { name: "group_array_sample", parameters, args: [v(type)] };
		for (const parameters of ["1", "5", "30", "1000"]) {
			// arrays with nulls have no clear order
			if (type !== "nullables" || parameters !== "1000") yield { name: "group_array_sorted", parameters, args: [v(type)] };
			if (!nested.includes(type)) yield { name: "group_array_sorted", parameters, args: [nullable(v(type))] };
		}
		yield { name: "group_array_insert_at", args: [v(type), v("small", 3)] };
		yield { name: "group_array_insert_at", parameters: "null, 20", args: [v(type), v("small", 3)] };
		yield { name: "group_array_insert_at", parameters: "7, 5", args: [v(type), v("small", 3)] };
		yield { name: "group_array_insert_at", parameters: "'5'", args: [v(type), v("uint64", 3)], rows: 1 };
		if (!nested.includes(type)) yield { name: "group_array_insert_at", args: [nullable(v(type)), nullable(v("small", 3))] };
		for (const name of ["group_array_moving_sum", "group_array_moving_avg", "moving_sum"]) {
			for (const parameters of ["", "1", "3", "500"]) yield { name, parameters, args: [v(type)] };
		}
		for (const parameters of ["", "','", "', ', 5", "'', 300", "',', 1, 2"]) {
			yield { name: "group_concat", parameters, args: [v(type)] };
			if (!nested.includes(type)) yield { name: "group_concat", parameters, args: [nullable(v(type))] };
		}
	}
	yield { name: "group_array_sorted", parameters: "2000", args: [v("real64")], rows: 3000 };
	yield { name: "group_array_sorted", parameters: "1500000", args: [v("real64")], rows: 3000 };
	yield { name: "group_array_sorted", parameters: "1500000", args: [v("string")], rows: 3000 };
	const names = ["group_array", "group_uniq_array", "group_array_last", "group_array_sample", "group_array_sorted", "group_concat"];
	for (const name of [...names, "group_array_moving_sum", "group_array_insert_at"]) {
		for (const parameters of ["0", "-1", "'a'", "1.5", "1, 2, 3", "null", "[1]", "'a', 0", "'a', -1", "'a', 'b'"]) {
			if (parameters.endsWith(", 0") && name === "group_array_sample") continue;
			yield { name, parameters, args: [v("int8")] };
		}
	}
	yield { name: "group_array_insert_at", args: [v("int8"), v("int8")] };
	yield { name: "group_array_insert_at", args: [v("int8"), v("uint32")] };
	yield { name: "group_array_insert_at", args: [v("int8"), v("float64")] };
	for (const parameters of ["1.5", "300", "-1", "'a'", "'-7'", "[1]"]) {
		for (const type of ["uint8", "int32", "string", "real64", "decimal64", "date", "array", "strings"])
			yield { name: "group_array_insert_at", parameters, args: [v(type), v("small", 3)] };
	}
}

const quantileNames = [
	"",
	"_exact",
	"_exact_low",
	"_exact_high",
	"_exact_exclusive",
	"_exact_inclusive",
	"_t_digest",
	"_timing",
	"_b_float16",
];
const weightedNames = ["_deterministic", "_exact_weighted", "_t_digest_weighted", "_timing_weighted", "_b_float16_weighted"];

function* quantiles(): Generator<Case> {
	const values = [
		"bool",
		"date",
		"date32",
		"datetime",
		"datetime64",
		"enum8",
		"string",
		"uuid",
		"ipv4",
		...numbers,
		"real32",
		"real64",
		...decimals,
	];
	const several = "0.5, 0.9, 0.01, 1, 0.25, 0.5, 0.999, 0";
	for (const name of quantileNames) {
		const inner = name === "_exact_exclusive" ? "0.5, 0.9, 0.01, 0.99, 0.25, 0.5" : several;
		const once = name === "_exact_exclusive";
		yield* unary(`quantile${name}`, values, { once });
		yield { name: `quantiles${name}`, args: [v("float64")] };
		for (const type of values) {
			for (const level of ["0.1", "0.5", "0.77", "1", "0"]) yield { name: `quantile${name}`, parameters: level, args: [v(type)], rows: 50 };
			yield { name: `quantiles${name}`, parameters: inner, args: [v(type)], once };
			yield { name: `quantiles${name}`, parameters: inner, args: [nullable(v(type))], rows: 3, once };
			yield { name: `quantiles${name}`, parameters: inner, args: [v(type)], rows: 0, once };
			yield { name: `quantiles${name}`, parameters: inner, args: [nullable(v(type))], rows: 0, once };
			yield { name: `quantiles${name}`, parameters: inner, args: [v(type)], rows: 1, once };
		}
		for (const type of ["uint64", "int32", "float32", "float64", "real64", "datetime", "small", "uint16"]) {
			for (const rows of [6000, 20000]) {
				yield { name: `quantiles${name}`, parameters: inner, args: [v(type)], rows, once };
				yield { name: `quantile${name}`, parameters: "0.3", args: [v(type)], rows, once };
			}
		}
	}
	for (const name of weightedNames) {
		const weights = [
			"uint8",
			"small",
			"int8",
			"uint64",
			"int64",
			"real64",
			"date",
			"bool",
			"enum8",
			"uint128",
			"int256",
			"decimal32",
			"string",
			"tuple",
			"ipv4",
			"datetime64",
		];
		for (const type of values) {
			yield { name: `quantile${name}`, args: [v(type), v("small", 3)] };
			yield { name: `quantile${name}`, args: [nullable(v(type)), nullable(v("small", 3), 8)] };
			yield { name: `quantiles${name}`, parameters: several, args: [v(type), v("small", 3)] };
			yield { name: `quantiles${name}`, parameters: several, args: [v(type), v("small", 3)], rows: 0 };
			yield { name: `quantiles${name}`, parameters: several, args: [nullable(v(type)), v("small", 3)], rows: 0 };
			yield { name: `quantile${name}`, args: [v(type), v("small", 3)], rows: 0 };
			yield { name: `quantile${name}`, parameters: "0.3", args: [v(type), v("small", 3)], rows: 4 };
		}
		for (const type of ["uint64", "real64", "uint16", "small"]) {
			for (const weight of weights) yield { name: `quantiles${name}`, parameters: several, args: [v(type), v(weight, 3)] };
			for (const rows of [6000, 20000, 60000])
				yield { name: `quantiles${name}`, parameters: several, args: [v(type), v("uint8", 3)], rows };
		}
	}
	for (const name of ["median", "p90", "p95", "p99", "median_exact", "median_timing", "median_tdigest", "median_bfloat16"]) {
		yield* unary(name, ["float64", "uint64", "decimal64", "date"]);
		for (const parameters of ["0.2", "2", "-1", "nan", "'a'", "null", "0.1, 0.2", "[1]"])
			yield { name, parameters, args: [v("int32")], rows: 5 };
		yield { name, args: [] };
	}
	for (const name of [...quantileNames, ...weightedNames]) {
		yield { name: `quantile${name}`, args: [] };
		yield { name: `quantile${name}`, parameters: "0.1, 0.2", args: [v("int32"), v("small")] };
		yield { name: `quantile${name}`, parameters: "1.5", args: [v("int32"), v("small")] };
	}
}

function* moments(): Generator<Case> {
	const ones = ["var_pop", "var_samp", "stddev_pop", "stddev_samp", "skew_pop", "skew_samp", "kurt_pop", "kurt_samp"];
	const values = [...numbers, "real32", "real64", "small", ...decimals, "bool", "enum8", "enum16", "date", "string", "array"];
	const stable = ["var_pop_stable", "var_samp_stable", "stddev_pop_stable", "stddev_samp_stable"];
	for (const name of [...ones, ...stable]) {
		yield* unary(name, values);
		for (const type of ["real32", "real64", "decimal32", "decimal128"]) {
			for (const rows of [0, 1, 2, 3, 1000, 60000]) yield { name, args: [v(type)], rows };
			yield { name: `${name}_if`, args: [v(type), condition] };
		}
		yield { name, args: [] };
		yield { name, args: [v("int8"), v("int8")] };
		yield { name, parameters: "1", args: [v("int8")] };
	}
	const pairs = ["covar_pop", "covar_samp", "corr"];
	for (const name of [...pairs, ...pairs.map((pair) => `${pair}_stable`)]) {
		for (const [i, type] of values.entries()) {
			yield { name, args: [v(type), v("real64", 2)] };
			yield { name, args: [v("int16"), v(type, 2)] };
			yield { name, args: [v(type), v(values[(i * 7) % 14]!, 2)] };
			yield { name, args: [v(type), v(type, 2)] };
		}
		for (const type of ["real32", "real64", "small"]) {
			for (const rows of [0, 1, 2, 3, 1000, 60000]) yield { name, args: [v(type), v(type, 2)], rows };
			yield { name, args: [nullable(v(type)), nullable(v(type, 2), 8)] };
			yield { name: `${name}_if`, args: [v(type), v(type, 2), condition] };
		}
		yield { name, args: [v("int8")] };
	}
}

function* statisticalTests(): Generator<Case> {
	const values = [...numbers, "real32", "real64", "small", ...decimals, "bool", "enum8", "date", "string"];
	const second = named(`cast(${hash(9)} % 2, 'uint8')`, "second");
	const groups = named(`cast(${hash(9)} % 5, 'uint32')`, "groups");
	const tests: [string, string[]][] = [
		["student_ttest", ["", "0.95", "0.5", "0.999", "0.", "1.", "1", "nan", "0.9, 0.9"]],
		["welch_ttest", ["", "0.95", "0.5", "0.999", "-0.5"]],
		["mean_ztest", ["1.5, 2., 0.95", "0., 0., 0.95", "100., 200., 0.7", "1., 1.", "1., 1., 1.", "-1., 1., 0.5", "inf, 1., 0.5"]],
		["mann_whitney_utest", ["", "'two-sided'", "'less'", "'greater'", "'less', 0", "'two-sided', 0", "'other'", "1", "'less', 0.5"]],
	];
	for (const [name, parameters] of tests) {
		const [first] = parameters;
		for (const type of values) yield { name, parameters: first!, args: [v(type), second] };
		for (const type of values) yield { name, parameters: first!, args: [v("real64"), v(type, 2)] };
		for (const parameter of parameters) {
			for (const type of ["real64", "real32", "small", "decimal64"]) {
				for (const rows of [2, 3, 5, 20, 300, 5000]) yield { name, parameters: parameter, args: [v(type), second], rows };
			}
			yield { name, parameters: parameter, args: [nullable(v("real64")), nullable(second)] };
			yield { name: `${name}_if`, parameters: parameter, args: [v("real64"), second, condition] };
			yield { name, parameters: parameter, args: [v("real64"), second], rows: 0 };
		}
		yield { name, args: [v("real64")] };
	}
	for (const type of values) {
		yield { name: "rank_corr", args: [v(type), v("real64", 2)] };
		yield { name: "rank_corr", args: [v("small"), v(type, 2)] };
		yield { name: "analysis_of_variance", args: [v(type), groups] };
		if (/^(u?int|float)\d+$/.test(type)) {
			yield { name: "analysis_of_variance", args: [v("real64"), named(`cast(${hash(2)} % 10, '${type}')`, `${type} below 10`)] };
		}
	}
	for (const rows of [0, 1, 2, 3, 5, 20, 300, 5000]) {
		yield { name: "rank_corr", args: [v("real64"), v("small")], rows };
		yield { name: "analysis_of_variance", args: [v("real64"), groups], rows };
		yield { name: "analysis_of_variance", args: [v("small"), second], rows };
		yield { name: "anova", args: [v("real32"), v("small", 2)], rows };
	}
	yield { name: "rank_corr", args: [nullable(v("real64")), v("small")] };
	yield { name: "analysis_of_variance", args: [nullable(v("real64")), groups] };
	yield { name: "analysis_of_variance", args: [v("real64"), v("uint64")] };
}

function* crossTabs(): Generator<Case> {
	for (const name of ["cramers_v", "cramers_v_bias_corrected", "contingency", "theils_u"]) {
		for (const type of everything) yield { name, args: [v(type), v("small", 2)] };
		for (const type of ["enum8", "string", "float32", "floats"]) yield { name, args: [v("small"), v(type, 2)] };
		for (const rows of [0, 1, 2, 3, 10, 1000, 20000]) {
			yield { name, args: [v("small"), v("bool", 2)], rows };
			yield { name, args: [v("string"), v("enum8", 2)], rows };
		}
		yield { name, args: [nullable(v("small")), v("small", 2)] };
		yield { name, args: [lowCardinality(v("string")), v("small", 2)] };
		yield { name: `${name}_if`, args: [v("small"), v("small", 2), condition] };
		yield { name, args: [v("small")] };
		yield { name, parameters: "1", args: [v("small"), v("small", 2)] };
	}
	yield* unary("entropy", everything);
	for (const rows of [0, 1, 2, 10, 1000, 20000]) {
		for (const type of ["small", "int16", "int64", "float64", "uint128", "int256", "string"])
			yield { name: "entropy", args: [v(type)], rows };
		yield { name: "entropy", args: [v("small"), v("string"), v("array")], rows };
	}
	yield { name: "entropy", args: [lowCardinality(v("string"))] };
	yield { name: "entropy_if", args: [v("small"), condition] };
	yield { name: "entropy", args: [] };
	const name = "categorical_information_value";
	const [a, b, c] = [2, 3, 5].map((part, i) => named(`cast(${hash(60 + i)} % ${part} = 0, 'uint8')`, `1 of ${part}`)) as [
		string,
		string,
		string,
	];
	for (const rows of [0, 1, 2, 10, 1000]) {
		yield { name, args: [a, b], rows };
		yield { name, args: [v("small"), v("bool"), a, b, c], rows };
	}
	yield { name, args: [nullable(a), nullable(b), c] };
	yield { name: `${name}_if`, args: [a, b, c, condition] };
	yield { name, args: ["null", b] };
	yield { name, args: [v("int8"), b] };
	yield { name, args: [b] };
}

function* eventSequences(): Generator<Case> {
	const times: [string, string][] = [
		["uint8", "100"],
		["uint16", "1000"],
		["uint32", "50"],
		["uint64", "300"],
		["uint128", "300"],
		["uint256", "30"],
		["date", "100"],
		["datetime", "300"],
	];
	const time = ([type, range]: [string, string], salt = 70) => {
		const small = `${hash(salt)} % ${range}`;
		const value =
			type === "date"
				? `to_date(cast(${small}, 'uint16'))`
				: type === "datetime"
					? `to_datetime(cast(${small}, 'uint32'), 'UTC')`
					: `cast(${small}, '${type}')`;
		return named(value, `${type} below ${range}`);
	};
	const [a, b, c, d] = [2, 3, 4, 5].map((part, i) => named(`${hash(80 + i)} % ${part} = 0`, `1 of ${part}`)) as [
		string,
		string,
		string,
		string,
	];
	const wide = { rows: 600 };
	for (const at of times) {
		yield { name: "window_funnel", parameters: "20", args: [time(at), a, b, c, d] };
		yield { name: "window_funnel", parameters: "20, 'strict_order'", args: [time(at), a, b, c] };
		yield { name: "sequence_match", parameters: "'(?1)(?2)(?3)(?4)'", args: [time(at), a, b, c, d], ...wide };
		yield { name: "sequence_count", parameters: "'(?1)(?t<=1)(?2)'", args: [time(at), a, b, c], ...wide };
	}
	for (const other of ["int32", "float64", "date32", "datetime64", "string"]) {
		yield { name: "window_funnel", parameters: "20", args: [v(other), a, b] };
		yield { name: "sequence_match", parameters: "'(?1)'", args: [v(other), a, b] };
	}
	const at = time(["uint32", "400"]);
	const second = time(["uint64", "400"]);
	const options = ["strict_deduplication", "strict_order", "strict_increase"].map((option) => `'${option}'`);
	for (const window of ["0", "1", "5", "50", "1000", "18446744073709551615"]) {
		for (let set = 0; set < 8; set++) {
			const parameters = [window, ...options.filter((_, i) => (set >> i) & 1)].join(", ");
			for (const rows of [3, 12, 200]) {
				yield { name: "window_funnel", parameters, args: [at, a, b, c, d], rows };
				yield { name: "window_funnel", parameters, args: [second, d, c, b], rows };
				yield { name: "window_funnel", parameters, args: [at, a], rows };
			}
		}
	}
	yield { name: "window_funnel", parameters: "10", args: [at, a, b], rows: 0 };
	yield { name: "window_funnel", parameters: "10", args: [nullable(at), nullable(a, 9), b] };
	yield { name: "window_funnel_if", parameters: "10", args: [at, a, b, c, condition] };
	for (const parameters of ["-1", "1.5", "1, 'strict'", "1, 'a'", "1, 1"]) yield { name: "window_funnel", parameters, args: [at, a, b] };
	yield { name: "window_funnel", parameters: "1", args: [at] };
	yield { name: "window_funnel", parameters: "1", args: [at, v("int8")] };
	const patterns = [
		"",
		"(?1)",
		"(?1)(?2)",
		"(?1).(?2)",
		"(?1).*(?2)(?3).*(?4)",
		".",
		"..",
		".*",
		"(?4)(?4)(?4)(?4)",
		"(?1)(?2)(?3)(?4)(?1)(?2)",
		"(?1)(?t<=1)(?2)",
		"(?1)(?t<1)(?2)",
		"(?1)(?t>=5)(?2)",
		"(?1)(?t>5)(?2)",
		"(?1)(?t==3)(?2)",
		"(?1)(?t<=3)(?2)(?t>2)(?3)(?t==1).(?4)",
		"(?1).*(?t>=10)(?2).*(?t<=10)(?3)",
		"(?t<=1)(?2)",
		"(?1)(?t<=1)",
		"(?1)(?t>=0)",
		"(?1)(?t>=1)",
		"(?1)(?t<=18446744073709551615)(?2)",
		"(?1)(?t<=)(?2)",
		"(?1)(?t<=-1)",
		"(?1)(?t<=+1)(?2)",
		"(?1)(?t<=99999999999999999999)",
		"(?1)(?t<=1)(?t<=2)",
		"(?5)",
		"(?0)",
		"(?1)x",
		"(?t1)",
		"(?1",
	];
	for (const pattern of patterns) {
		for (const name of ["sequence_match", "sequence_count"]) {
			for (const rows of [5, 40, 1000]) yield { name, parameters: `'${pattern}'`, args: [at, a, b, c, d], rows };
			yield { name, parameters: `'${pattern}'`, args: [second, a, b, c, d], rows: 100 };
		}
	}
	for (const name of ["sequence_match", "sequence_count"]) {
		yield { name, parameters: "'(?1)'", args: [at, a, b], rows: 0 };
		yield { name, parameters: "''", args: [at, a, b], rows: 0 };
		yield { name, parameters: "'(?1)(?2)'", args: [nullable(at), nullable(a, 9), b] };
		yield { name: `${name}_if`, parameters: "'(?1)(?2)'", args: [at, a, b, condition] };
		yield { name, parameters: "'(?1)'", args: [at, a] };
		yield { name, parameters: "'(?1)'", args: [at, a, v("int8")] };
		yield { name, parameters: "'(?1)', 1", args: [at, a, b] };
		yield { name, parameters: "1", args: [at, a, b] };
	}
	for (const rows of [0, 1, 2, 5, 200]) {
		yield { name: "retention", args: [a, b, c, d], rows };
		yield { name: "retention", args: [d, v("small"), c, a, b], rows };
	}
	yield { name: "retention", args: [nullable(a), nullable(b)] };
	yield { name: "retention_if", args: [a, b, condition] };
	yield { name: "retention", args: [a] };
	yield { name: "retention", args: [a, v("int8")] };
	yield { name: "retention", args: Array.from({ length: 32 }, (_, i) => named(`${hash(100 + i)} % 20 = 0`, `event ${i}`)), rows: 40 };
	const settings = { allow_experimental_funnel_functions: "1" };
	const name = "sequence_next_node";
	for (const parameters of [
		"'forward', 'head'",
		"'backward', 'tail'",
		"'forward', 'first_match'",
		"'backward', 'first_match'",
		"'forward', 'last_match'",
		"'backward', 'last_match'",
	]) {
		for (const rows of [0, 1, 2, 3, 5, 12, 60, 200]) {
			yield { name, parameters, args: [at, v("string"), a], rows, settings };
			yield { name, parameters, args: [at, v("string"), a, b], rows, settings };
			yield { name, parameters, args: [second, v("string"), a, a, b, a], rows, settings };
		}
		for (const type of times) yield { name, parameters, args: [time(type), v("string"), a, b], settings };
		yield { name, parameters, args: [nullable(at), nullable(v("string"), 9), a, b], settings };
		yield { name: `${name}_if`, parameters, args: [at, v("string"), a, b, condition], settings };
	}
	yield { name, parameters: "'forward', 'head'", args: [at, v("string"), a] };
	for (const parameters of [
		"",
		"'forward'",
		"'a', 'head'",
		"'forward', 'a'",
		"'forward', 'tail'",
		"'backward', 'head'",
		"1, 2",
		"'forward', 'head', 3",
	]) {
		yield { name, parameters, args: [at, v("string"), a], settings };
	}
	const parameters = "'forward', 'head'";
	yield { name, parameters, args: [at, v("string")], settings };
	yield { name, parameters, args: [at, v("int8"), a], settings };
	yield { name, parameters, args: [v("int8"), v("string"), a], settings };
	yield { name, parameters, args: [at, v("string"), v("int8")], settings };
	yield { name, parameters, args: [at, v("string"), a, v("int8")], settings };
}

function* topK(): Generator<Case> {
	const small = [integers, floats, others, decimals, nested].flat();
	const few = (type: string, count: number, salt = 0) =>
		named(`cast(least(${hash(salt)} % ${count}, ${hash(salt + 50)} % ${count}), '${type}')`, `${type} below ${count}#${salt}`);
	for (const type of small) {
		for (const parameters of ["3", "2, 1, 2", "5, 0, 100"]) {
			yield { name: "top_k", parameters, args: [v(type)], anyState: true };
			yield { name: "top_k_exact", parameters: parameters.replace(", 2", ""), args: [v(type)], anyState: true };
		}
		yield { name: "approx_top_k", parameters: "4, 5", args: [v(type)] };
		yield { name: "top_k_weighted", parameters: "4, 1, 2", args: [v(type), few("uint8", 9)] };
		yield { name: "approx_top_k_sum", parameters: "4, 4", args: [v(type), few("uint16", 700)] };
		yield { name: "top_k_exact_weighted", parameters: "10", args: [v(type), few("uint16", 700)] };
	}
	for (const type of [
		"uint8",
		"int16",
		"uint32",
		"int64",
		"uint128",
		"int256",
		"float32",
		"float64",
		"string",
		"date",
		"nullable(int8)",
		"low_cardinality(string)",
	]) {
		for (const parameters of ["3", "3, true", "2, 0, 1", "10, 1, 3", "20, 1, 1"]) {
			for (const rows of [0, 30, 1000]) {
				yield { name: "top_k", parameters, args: [few(type, 100)], rows };
				yield { name: "top_k_weighted", parameters, args: [few(type, 60), few("uint8", 40, 1)], rows };
			}
		}
		yield { name: "approx_top_k", parameters: "7, 16", args: [few(type, 100)], rows: 2000 };
		yield { name: "approx_top_k_sum", parameters: "7, 20", args: [few(type, 100), few("uint16", 500, 1)], rows: 2000 };
		yield { name: "top_k_exact", parameters: "7", args: [few(type, 100)], rows: 2000 };
		yield { name: "top_k_exact", parameters: "7, 1, 200", args: [few(type, 100)], rows: 30 };
		yield { name: "top_k_exact_weighted", parameters: "7, 0", args: [few(type, 100), few("uint16", 500, 1)], rows: 2000 };
	}
	for (const type of everything) {
		yield { name: "top_k_weighted", parameters: "4, 1, 2", args: [few("uint8", 20), v(type)] };
		yield { name: "top_k_exact_weighted", parameters: "10", args: [few("uint8", 20), v(type)] };
	}
	const value = few("uint16", 30);
	for (const name of ["top_k", "approx_top_k", "top_k_exact"]) {
		for (const parameters of [
			"0",
			"3, 0",
			"3, 1, 0",
			"3, 1, 100000000",
			"3, 100000000",
			"20000000",
			"-1",
			"'a'",
			"3, 'a'",
			"3, 1, 'a'",
			"1, 1, 1, 1",
			"3.7",
			"nan",
			"3, nan",
			"3, 0.5",
			"null",
			"3, null",
		]) {
			yield { name, parameters, args: [value] };
		}
		yield { name, parameters: "3", args: [value, value] };
	}
	for (const name of ["top_k_weighted", "approx_top_k_sum", "top_k_exact_weighted"]) {
		yield { name, parameters: "3", args: [value] };
		yield { name: `${name}_if`, parameters: "3, 1, 2", args: [value, few("uint8", 5, 1), condition] };
		yield { name: `${name}_distinct`, parameters: "3, 1, 2", args: [value, few("uint8", 5, 1)] };
	}
	yield { name: "top_k_array", parameters: "3, 1, 3", args: [v("array")] };
}

/** Deltas, intervals, points and rates. */
function* pointsInTime(): Generator<Case> {
	const all = [...numbers, "real32", "real64", ...decimals, ...others, "array"];
	const below = (type: string, count: number, salt = 0, start = 0) =>
		named(
			`cast(cast(${hash(salt + 60)} % ${count}, 'int64') + ${start}, '${type}')`,
			`${type} from ${start} below ${start + count}#${salt}`,
		);
	yield* unary("delta_sum", all, { order: "number" });
	for (const [i, type] of all.entries()) {
		yield { name: "delta_sum_timestamp", args: [v(type), below("uint32", 100)] };
		yield { name: "delta_sum_timestamp", args: [v("int16"), v(type)] };
		yield { name: "delta_sum_timestamp", args: [v(all[(i * 5) % all.length]!), v(type)] };
	}
	for (const rows of [0, 1, 2, 3, 1000]) {
		yield { name: "delta_sum", args: [v("int32")], rows };
		yield { name: "delta_sum_timestamp", args: [v("int32"), below("datetime", 1000)], rows };
	}
	yield { name: "delta_sum_timestamp", args: [nullable(v("int32")), nullable(below("datetime", 1000), 9)] };
	yield { name: "delta_sum_if", args: [v("int32"), condition] };
	yield { name: "delta_sum", parameters: "1", args: [v("int32")] };
	yield { name: "delta_sum", args: [v("int32"), v("int32")] };

	for (const name of ["interval_length_sum", "max_intersections", "max_intersections_position"]) {
		const anyState = name !== "interval_length_sum";
		for (const type of all) {
			yield { name, args: [v(type), v(type, 2)], anyState };
			yield { name, args: [v(type), v("int8")], anyState };
		}
		for (const type of [...numbers, "date", "datetime"].filter((type) => !/128|256/.test(type))) {
			for (const rows of [0, 1, 3, 40, 1000]) yield { name, args: [below(type, 100), below(type, 27, 1, 100)], rows, anyState };
			yield { name, args: [below(type, 60), below(type, 60, 1)], rows: 30, anyState };
		}
		yield { name, args: [nullable(v("int32")), nullable(v("int32", 9), 8)], anyState };
		yield { name, args: [nullable(v("int64")), v("int64", 9)], anyState };
		yield { name: `${name}_if`, args: [v("int64"), v("int64", 9), condition] };
		yield { name, parameters: "1", args: [v("int64"), v("int64", 9)] };
		yield { name, args: [v("int64")] };
	}

	for (const name of ["bounding_ratio", "simple_linear_regression", "lttb"]) {
		const more = name === "lttb" ? { parameters: "10" } : {};
		for (const [i, type] of all.entries()) {
			yield { name, args: [v(type), v("real64", 2)], ...more };
			yield { name, args: [v("int16"), v(type, 2)], ...more };
			yield { name, args: [v(type), v(all[(i * 7) % 14]!, 2)], ...more };
		}
		for (const rows of [0, 1, 2, 3, 1000, 60000]) yield { name, args: [v("real64"), v("real64", 2)], rows, ...more };
		yield { name, args: [nullable(v("real64")), nullable(v("int32"), 9)], ...more };
		yield { name: `${name}_if`, args: [v("real64"), v("int32"), condition], ...more };
		yield { name, args: [v("real64")], ...more };
		yield { name, parameters: "1, 2", args: [v("real64"), v("real64")] };
	}
	for (const parameters of ["0", "1", "2", "3", "4", "5", "7", "50", "199", "200", "201", "-1", "4.", "'a'", "null"]) {
		yield { name: "lttb", parameters, args: [below("uint32", 1000), v("real64")] };
		yield { name: "lttb", parameters, args: [below("float64", 20), below("float32", 10, 1)] };
	}

	for (const type of all) {
		yield { name: "exponential_moving_average", parameters: "7.5", args: [v(type), below("uint16", 100)] };
		yield { name: "exponential_moving_average", parameters: "100", args: [v("real64"), v(type)] };
		yield { name: "xirr", args: [v(type), v("date")], anyState: true, noMerge: true };
		yield { name: "xirr", args: [v("smallInt"), v(type)], anyState: true, noMerge: true };
		yield { name: "xirr", args: [v("smallInt"), v("date"), v(type)], anyState: true, noMerge: true };
	}
	for (const parameters of ["1", "0", "-3", "1e-300", "nan", "inf", "'a'", "null", "1, 2"]) {
		yield { name: "exponential_moving_average", parameters, args: [v("real64"), below("uint16", 100)] };
	}
	for (const name of ["exponential_moving_average", "exponential_moving_average_if"]) {
		const last = name.endsWith("_if") ? [condition] : [];
		for (const rows of [0, 1, 2, 1000]) yield { name, parameters: "3", args: [v("real64"), below("uint16", 100), ...last], rows };
	}
	yield { name: "exponential_moving_average", parameters: "3", args: [nullable(v("real64")), below("uint16", 100)] };
	yield { name: "exponential_moving_average", parameters: "3", args: [v("real64")] };
	for (const rows of [0, 1, 2, 5, 20, 23, 24, 25, 100, 129, 1000]) {
		yield { name: "xirr", args: [v("smallInt"), v("date")], rows, anyState: true, noMerge: true };
		yield { name: "xirr", args: [v("real64"), below("date", 400)], rows, anyState: true, noMerge: true };
		yield { name: "xirr", args: [v("real32"), below("date", 400), v("real64", 4)], rows, anyState: true, noMerge: true };
		yield {
			name: "xirr",
			args: [named("if(number = 0, -1000., 300.)", "loan"), named("to_date(number * 30)", "months")],
			rows,
			anyState: true,
			noMerge: true,
		};
		yield {
			name: "xirr",
			args: [named("if(number % 11 = 0, -1000., 101.3)", "loans"), below("date", 30)],
			rows,
			anyState: true,
			noMerge: true,
		};
	}
	yield { name: "xirr", args: [nullable(v("smallInt")), nullable(v("date"), 9)], anyState: true, noMerge: true };
	yield { name: "xirr_if", args: [v("smallInt"), v("date"), condition], anyState: true, noMerge: true };
	yield { name: "xirr", args: [v("smallInt")], anyState: true, noMerge: true };
	yield { name: "agg_throw", parameters: "0.", args: [v("int8"), v("string")] };
	yield { name: "agg_throw", parameters: "1.", args: [v("int8")] };
	yield { name: "agg_throw", args: [v("int8")] };
	for (const parameters of ["1", "'a'", "0., 0."]) yield { name: "agg_throw", parameters, args: [v("int8")] };
}

function* mappedArrays(): Generator<Case> {
	const all = [...numbers, "real32", ...decimals, ...others, ...nested];
	const size = (salt = 1) => `range(city_hash64(number, 1000) % ${salt === 1 ? 4 : 5})`;
	/** Arrays whose lengths are the same for all types; each element is made as if it were a row. */
	const list = (type: string, salt = 1, isNullable = false, many = 7) => {
		const element = values[type]!(salt)
			.replaceAll("number", `(number * 31 + x * 17) % ${many}`)
			.replaceAll("array_map(x ->", "array_map(y ->");
		const one = isNullable ? `if(city_hash64(number, x, ${salt}) % 4 = 0, null, ${element})` : element;
		return named(`array_map(x -> ${one}, ${size()})`, `array of ${isNullable ? "nullable " : ""}${type}#${salt}`);
	};
	const simple = all.filter((type) => !nested.includes(type));
	const functions = ["sum_mapped_arrays", "min_mapped_arrays", "max_mapped_arrays", "sum_map_with_overflow", "sum_map"];
	for (const name of functions) {
		for (const type of simple) {
			const isWide = /256/.test(type);
			yield { name, args: [list(type), list("int32", 2)] };
			yield { name, args: [list("small"), list(type, 2, false, 40)], anyState: /^decimal/.test(type), noMerge: isWide };
			yield { name, args: [list("small"), list(type, 2, true, 40)], anyState: /^decimal/.test(type), noMerge: isWide };
		}
		for (const rows of [0, 1, 1000]) {
			yield { name, args: [list("int16"), list("float64", 2), list("int64", 3, false, 100)], rows };
			yield { name, args: [named(`(${list("small")}, ${list("int64", 3, false, 100)})`, "tuple of arrays")], rows };
		}
		yield { name: `${name}_if`, args: [list("small"), list("uint64", 2), condition] };
		yield { name, args: [list("small"), named(`array_map(x -> x, range(number % 3))`, "other lengths")] };
		yield { name, parameters: "1", args: [list("small"), list("uint64", 2)] };
		yield { name, args: [list("small")] };
		yield { name, args: [v("int8")] };
		yield { name, args: [list("small"), v("int8")] };
		yield { name, args: [v("int8"), list("small")] };
		yield { name, args: [v("int8"), v("int8")] };
		yield { name, args: [named(`(${list("small")},)`, "tuple of one")] };
	}
	for (const type of ["array", "strings", "nullables", "tuple"]) {
		yield { name: "min_mapped_arrays", args: [list("small"), list(type, 2)] };
		yield { name: "max_mapped_arrays", args: [list("small"), list(type, 2)] };
		yield { name: "max_mapped_arrays", args: [list(type), list("int8", 2)] };
	}
	const filters: [string, string][] = [
		["small", "[1, 3, 5, 257]"],
		["small", "[]"],
		["small", "[-1]"],
		["int8", "[-1, -3, -300]"],
		["int8", "[1]"],
		["string", "['', '1', '2', '3', '7']"],
		["string", "[1]"],
		["float64", "[1., 2., nan, 3.]"],
		["float32", "[1., 2., 3.]"],
		["float64", "[1]"],
		["uint64", "[1, 18446744073709551615]"],
		["uint128", "[1]"],
		["int128", "[1]"],
		["decimal32", "[1.]"],
		["date", "[1]"],
		["uuid", "[1]"],
		["ipv4", "[1]"],
		["ipv6", "['1']"],
		["datetime64", "[1]"],
		["small", "1"],
		["small", "[1], [2]"],
		["small", "['a']"],
		["small", "[1.5]"],
		["enum8", "[1]"],
		["array", "[1]"],
		["small", "null"],
	];
	for (const name of ["sum_map_filtered", "sum_map_filtered_with_overflow"]) {
		for (const [type, parameters] of filters) yield { name, parameters, args: [list(type), list("int16", 2)], noMerge: true };
		for (const type of [...simple, "array"])
			yield { name, parameters: "[1, 3, 5]", args: [list("small"), list(type, 2)], noMerge: true, anyState: /^decimal/.test(type) };
		yield { name, args: [list("small"), list("int16", 2)] };
	}
}

function* plots(): Generator<Case> {
	for (const type of everything) {
		yield { name: "histogram", parameters: "5", args: [v(type)] };
		// Proton walks over all places between the first and the last one
		if (!/^(uint(32|64|128|256)|datetime)$/.test(type)) yield { name: "sparkbar", parameters: "9", args: [v(type), v("int16", 2)] };
		yield { name: "sparkbar", parameters: "9", args: [named("number % 97", "small"), v(type)] };
		yield { name: "sparkbar", parameters: "200", args: [named("number % 97", "small"), v(type)] };
		yield { name: "sparkbar", parameters: "9, 3, 20", args: [v(type), v("int16", 2)] };
	}
	const normal = [
		named("to_float64(city_hash64(number) % 1000)", "0..999"),
		named("sin(number)", "sin"),
		named("number", "number"),
		named("pow(1.1, number % 700)", "powers"),
		named("to_float32(1 / (number + 1))", "1/n"),
		nullable("to_float64(city_hash64(number) % 100)", 5),
	];
	for (const parameters of ["1", "2", "3", "10", "50", "250", "0", "251", "-1", "3.", "4294967299", "'a'", "1, 2"]) {
		for (const arg of normal) for (const rows of [0, 1, 30, 2000]) yield { name: "histogram", parameters, args: [arg], rows };
	}
	yield { name: "histogram", parameters: "5", args: [named("number / 0", "inf")] };
	yield { name: "histogram_if", parameters: "3", args: [v("int8"), condition] };
	const xs: [string, string][] = [
		["to_uint8(number)", "uint8"],
		["to_uint16(number * 7)", "uint16"],
		["to_uint32(city_hash64(number) % 60)", "uint32"],
		["to_uint64(number * number)", "uint64"],
		["to_uint128(number * 5)", "uint128"],
		["to_uint256(city_hash64(number) % 1000)", "uint256"],
		["to_date(city_hash64(number) % 40 + 10000)", "date"],
		["to_datetime(city_hash64(number) % 4000 + 10000)", "datetime"],
	];
	const ys = [
		"to_int8(number % 5 - 2)",
		"city_hash64(number, 1) % 1000",
		"to_float32(city_hash64(number, 2) % 77 / 7)",
		"sin(number)",
		"to_int128(number) - 20",
		"to_uint32(number * 1e8)",
		"if(number % 3 = 0, nan, 1.5)",
		"3",
		"to_uint8(100)",
		"to_int16(30000)",
	];
	for (const [x, label] of xs) {
		for (const y of ys) {
			for (const rows of [1, 5, 300]) {
				yield { name: "sparkbar", parameters: "9", args: [named(x, label), named(y, y)], rows };
				yield { name: "sparkbar", parameters: "77", args: [named(x, label), named(y, y)], rows };
				yield { name: "sparkbar", parameters: "11, 3, 40", args: [named(x, label), named(y, y)], rows };
				yield { name: "sparkbar", parameters: "50, 10, 40", args: [named(x, label), named(y, y)], rows };
			}
		}
	}
	const [x, y] = [named("number", "x"), named("number", "y")];
	for (const parameters of [
		"0",
		"1",
		"-1",
		"1.5",
		"9, 1",
		"9, -1, 5",
		"9, 5, 1",
		"9, 'a', 'b'",
		"1000000, 0, 10",

		"1, 2, 3, 4",
		"null",
	]) {
		yield { name: "sparkbar", parameters, args: [x, y] };
	}
	yield { name: "sparkbar", args: [x, y] };
	yield { name: "sparkbar", parameters: "9", args: [x] };
	yield { name: "sparkbar", parameters: "9", args: [x, y, y] };
	yield { name: "sparkbar_if", parameters: "9", args: [x, y, condition] };
}

function* regressions(): Generator<Case> {
	for (const name of ["stochastic_linear_regression", "stochastic_logistic_regression"]) {
		for (const type of everything) {
			yield { name, parameters: "0.001, 0.1, 5, 'SGD'", args: [v(type), v("int8", 2)] };
			yield { name, parameters: "0.001, 0.1, 5, 'SGD'", args: [named("number % 7", "small"), v(type), v("int8", 2)] };
		}
		const target = named(name.includes("linear") ? "number * 3 + 2" : "if(number % 3 = 0, 1, -1)", "target");
		const args = [target, named("number % 10", "x"), named("to_float32(number / 100)", "x2")];
		for (const method of ["SGD", "Momentum", "Nesterov", "Adam", "Other"]) {
			for (const first of ["0.01, 0.01, 1", "0.01, 0.1, 3", "0.00001, 0, 15"]) {
				for (const rows of [0, 1, 7, 200, 1000]) {
					// Proton reads the momentum of models without any step from nowhere
					const noMerge = /^[MN]/.test(method) && rows < 200;
					yield { name, parameters: `${first}, '${method}'`, args, rows, noMerge };
					yield { name, parameters: `${first}, '${method}'`, args: args.slice(0, 2), rows, noMerge };
				}
			}
		}
		for (const parameters of [
			"1",
			"0.1, 1.",
			"0.1, 0.1, 0",
			"0.1, 0.1, -1",
			"0.1, 0.1, 1.9",
			"0.1, 0.1, 'a'",
			"'a'",
			"0.1, 0.1, 3, 5",
			"1, 2, 3, 'SGD', 5",
			undefined,
		]) {
			for (const rows of [0, 7, 100]) yield { name, ...(parameters && { parameters }), args, rows };
		}
		yield { name, args: [target] };
		yield { name: `${name}_if`, args: [...args, condition] };
		yield { name, parameters: "0.01, 0.1, 3, 'SGD'", args: [target, nullable("number % 5", 4)] };
	}
}

function* flamesAndPaths(): Generator<Case> {
	const settings = { allow_introspection_functions: "1" };
	const base = "188900977659392";
	const stack = named(
		`array_map(x -> if(x = 3 and number % 11 = 0, 0::uint64, ${base} + city_hash64(number, x) % 3), range(city_hash64(number) % 5))`,
		"stack",
	);
	const flame = { name: "flameGraph", settings, noBytes: true };
	const size = named("to_int64(number % 7) - 3", "size");
	const address = named("to_uint64(city_hash64(number, 5) % 20)", "address");
	for (const rows of [0, 1, 5, 200, 1000]) {
		yield { ...flame, args: [stack], rows };
		yield { ...flame, args: [stack, size], rows };
		yield { ...flame, args: [stack, size, address], rows };
		yield { ...flame, args: [stack, size, named("to_uint64(1)", "one")], rows };
		yield { ...flame, args: [stack, named("if(number % 2 = 0, 5, -5)::int64", "5 or -5"), address], rows };
		yield { ...flame, name: "flameGraph_if", args: [stack, size, address, condition], rows };
		yield { ...flame, args: [stack, nullable("to_int64(number % 7) - 3", 4), address], rows };
	}
	yield { name: "flameGraph", args: [stack], noBytes: true };
	yield { ...flame, parameters: "1", args: [stack] };
	yield { ...flame, args: [stack, size, address, size] };
	yield { ...flame, args: [v("int8")] };
	yield { ...flame, args: [stack, v("int8")] };
	yield { ...flame, args: [stack, size, v("int8")] };

	const dynamics = [
		named(
			"multi_if(number % 5 = 0, null::dynamic, number % 5 = 1, number::int32::dynamic, number % 5 = 2, [number]::dynamic, 'a'::dynamic)",
			"dynamic",
		),
		named("if(number % 5 = 0, number::float64::dynamic(max_types=1), 'a'::dynamic(max_types=1))", "dynamic with 1 type"),
	];
	const objects = [
		["json", "json"],
		["json(a uint8, z string)", "json with typed paths"],
		["json(max_dynamic_paths=2)", "json with 2 paths"],
	].map(([type, label]) =>
		named(
			`cast(multi_if(number % 4 = 0, '{}', number % 4 = 1, '{"a" : 1, "b" : {"c" : "' || to_string(number) || '", "d" : 1.5}}', number % 4 = 2, '{"e" : [1, 2], "b" : {"c" : ' || to_string(number) || '}, "z" : "x"}', '{"y' || to_string(number % 3) || '" : true, "b" : null}'), '${type}')`,
			label!,
		),
	);
	// names in states come in the order in which Proton finds them in its columns
	const anyState = true;
	for (const rows of [0, 1, 4, 200]) {
		for (const arg of dynamics) {
			yield { name: "distinct_dynamic_types", args: [arg], rows, anyState };
			yield { name: "distinct_dynamic_types_if", args: [arg, condition], rows, anyState };
		}
		for (const arg of objects) {
			for (const name of ["distinct_json_paths", "distinct_json_paths_and_types"]) {
				yield { name, args: [arg], rows, anyState };
				yield { name: `${name}_if`, args: [arg, condition], rows, anyState };
			}
		}
	}
	for (const name of ["distinct_dynamic_types", "distinct_json_paths", "distinct_json_paths_and_types"]) {
		yield { name, args: [v("int8")] };
		yield { name, args: [v("int8"), v("int8")] };
		yield { name, parameters: "1", args: [v("int8")] };
	}
	for (const type of everything) yield { name: "nothing", args: [v(type)] };
	yield { name: "nothing", args: [nullable("number", 3), v("int8")] };
	yield { name: "nothing", args: [v("int8"), v("string")], rows: 0 };
	yield { name: "nothing_if", args: [v("int8"), condition] };
	yield { name: "nothing", parameters: "1", args: [v("int8")] };
}

function* bitmaps(): Generator<Case> {
	const many = [
		named("number", "number"),
		named("to_uint32(city_hash64(number))", "uint32 hash"),
		named("city_hash64(number, 3) % 100000", "0..99999"),
		named("to_int32(number * 7) - 500", "int32"),
		named("to_int64(city_hash64(number))", "int64 hash"),
		named("to_uint8(number % 40)", "40 values"),
		named("to_int16(number) - 20", "int16"),
	];
	for (const name of ["group_bitmap", "group_bitmap_and", "group_bitmap_or", "group_bitmap_xor"]) {
		for (const type of everything) yield { name, args: [v(type)] };
		for (const type of integers) yield { name, args: [nullable(values[type]!(1), 4)] };
		yield { name, args: [v("uint8"), v("uint8")] };
		yield { name, parameters: "1", args: [v("uint8")] };
	}
	for (const arg of many) {
		for (const rows of [0, 1, 31, 32, 33, 34, 1000, 20000]) yield { name: "group_bitmap", args: [arg], rows };
		yield { name: "group_bitmap_if", args: [arg, condition] };
	}
	const type = "aggregate_function(group_bitmap, uint32)";
	for (const name of ["group_bitmap_and", "group_bitmap_or", "group_bitmap_xor"]) {
		for (const size of [1, 3, 20, 60, 400]) {
			const bitmap = named(
				`cast(bitmap_build(array_map(x -> to_uint32(city_hash64(number, x) % ${size + 5}), range(number % 9 = 0 ? 0 : ${size}))), '${type}')`,
				`bitmaps of ${size}`,
			);
			for (const rows of [0, 1, 3, 40, 200]) {
				// a state looks like one of `group_bitmap`, so `_merge` does not find the function again
				yield { name, args: [bitmap], rows, noMerge: true };
				yield { name: `${name}_if`, args: [bitmap, condition], rows };
			}
		}
	}
}

/** The order of values in tables of uuids shows whether their two halves are hashed in the order of Proton. */
function* uuids(): Generator<Case> {
	const key = "reinterpret_as_uuid(sip_hash128(number % 300, 9))";
	for (const rows of [10, 200, 2000]) {
		for (const name of [
			"group_uniq_array",
			"unique",
			"unique_exact",
			"unique_combined",
			"unique_combined64",
			"unique_hll12",
			"unique_up_to",
		]) {
			yield { name, args: [key], rows };
			if (name !== "group_uniq_array") yield { name, args: [key, v("uint8")], rows };
		}
		yield { name: "count_distinct", args: [key], rows };
		yield { name: "group_array_distinct", args: [key], rows };
		for (const name of ["count_map", "sum_map", "max_map"]) yield { name, args: [`map_cast(${key}, number)`], rows };
	}
}

function* unique(): Generator<Case> {
	const estimates = ["unique", "unique_hll12", "unique_combined", "unique_combined64"];
	for (const name of [...estimates, "unique_exact", "unique_up_to"]) {
		yield* unary(name, everything);
		for (const type of ["uint8", "float64", "string", "array", "tuple", "uuid", "decimal64"])
			yield { name, args: [v(type), v("int32", 2)] };
		yield { name, args: [v("string"), v("nullables", 2), v("string", 3)] };
		yield { name, args: [nullable(v("string")), nullable(v("uint8"), 8)] };
		yield { name, args: [v("float32")], rows: 3000 };
		for (const type of ["uint64", "int32", "string", "array", "uuid"])
			for (const rows of [3000, 40000]) yield { name, args: [v(type)], rows };
		yield { name, args: [] };
		yield { name, parameters: "3", args: [v("uint8")] };
		yield { name, args: ["if(number % 2 = 0, -0., 0.)"] };
	}
	const many = "number * 7919";
	for (const rows of [70000, 150000, 700000]) for (const name of estimates) yield { name, args: [many], rows };
	yield { name: "unique_exact", args: [many], rows: 90000 };
	for (const parameters of ["12", "13", "14", "15", "16", "18", "20", "11", "21", "'a'", "12.5", "-1", "12, 13", "null", "[12]"]) {
		for (const rows of [100, 30000])
			for (const type of ["int32", "string"]) yield { name: "unique_combined", parameters, args: [v(type)], rows };
	}
	yield { name: "unique_combined", parameters: "20", args: [many], rows: 700000 };
	yield { name: "unique_combined64", parameters: "20", args: [many], rows: 700000 };
	yield { name: "unique_combined64", parameters: "12", args: [many], rows: 700000 };
	for (const type of [...everything])
		for (const parameters of ["0", "1", "20", "100"]) yield { name: "unique_up_to", parameters, args: [v(type)] };
	for (const parameters of ["101", "'a'", "1, 2", "-1"]) yield { name: "unique_up_to", parameters, args: [v("int8")] };
}

export function* cases(): Generator<Case> {
	yield* moments();
	yield* statisticalTests();
	yield* crossTabs();
	yield* eventSequences();
	yield* topK();
	yield* pointsInTime();
	yield* mappedArrays();
	yield* plots();
	yield* regressions();
	yield* flamesAndPaths();
	yield* bitmaps();
	yield* quantiles();
	yield* uuids();
	yield* unique();
	yield* groupArrays();
	yield* extremeRows();
	yield* extremes();
	yield* sums();
	yield* combinators();
}
