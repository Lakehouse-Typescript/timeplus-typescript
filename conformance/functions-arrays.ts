/**
 * Compares functions of arrays, tuples and maps with a running Proton, by random queries: `node conformance/functions-arrays.ts <count> <seed>`.
 * `ONLY=<regular expression>` picks templates.
 */
import { compareRandom, type Random } from "./random-queries.ts";

/** Some values of each type. There are few of them, so that equal ones meet often. */
const pools: Readonly<Record<string, readonly string[]>> = {
	uint8: ["0", "1", "2", "3", "200", "255"],
	uint16: ["0", "1", "2", "300", "65535"],
	uint32: ["0", "1", "2", "70000", "4294967295"],
	uint64: ["0", "1", "2", "3", "5000000000", "18446744073709551614", "18446744073709551615"],
	int8: ["0", "1", "-1", "2", "-128", "127"],
	int32: ["0", "1", "-1", "2", "-70000", "2147483647"],
	int64: ["0", "1", "-1", "2", "-9223372036854775808", "9223372036854775807"],
	int128: ["0", "1", "-1", "170141183460469231731687303715884105727"],
	uint256: ["0", "1", "2", "115792089237316195423570985008687907853269984665640564039457584007913129639935"],
	float32: ["0", "-0.0", "1", "2.5", "-1", "nan", "inf", "0.125"],
	float64: ["0", "-0.0", "1", "2.5", "-1", "nan", "-inf", "1e300", "0.1"],
	"decimal(9, 2)": ["0", "1", "-1", "2.5", "1000.25"],
	"decimal(38, 5)": ["0", "1", "-1", "2.5", "123456789012345678901234.5"],
	date: ["'1970-01-01'", "'2020-02-29'", "'2149-06-06'"],
	"datetime64(3, 'UTC')": ["'1970-01-01 00:00:00'", "'2020-02-29 12:34:56.789'", "'2020-02-29 12:34:56.788'"],
	string: ["''", "'a'", "'b'", "'ab'", "'abc'", "'a\\0'", "'long enough not to be short 1'"],
	"fixed_string(2)": ["''", "'a'", "'b'", "'ab'"],
	uuid: ["'00000000-0000-0000-0000-000000000000'", "'61f0c404-5cb3-11e7-907b-a6006ad3dba0'"],
	ipv4: ["'0.0.0.0'", "'1.2.3.4'"],
	bool: ["true", "false"],
	"enum8('a' = 1, 'b' = 2)": ["'a'", "'b'"],
	"nullable(uint8)": ["0", "1", "NULL", "2"],
	"nullable(int64)": ["0", "-1", "NULL", "5"],
	"nullable(string)": ["''", "'a'", "NULL", "'b'"],
	"nullable(float64)": ["0", "-0.0", "NULL", "nan"],
	// Without the empty text: Proton only sometimes finds it.
	"low_cardinality(string)": ["'a'", "'b'", "'ab'"],
	"low_cardinality(nullable(string))": ["'a'", "'b'", "NULL"],
	"low_cardinality(uint16)": ["1", "2", "65535"],
	"array(uint8)": ["[]", "[1]", "[1,2]", "[0]"],
	"array(nullable(string))": ["[]", "['a']", "[NULL]", "['a',NULL]"],
	"tuple(uint8, string)": ["(1,'a')", "(0,'')", "(1,'b')"],
	"tuple(int32, nullable(uint8))": ["(1,1)", "(1,NULL)", "(-1,0)"],
	"map(string, uint8)": ["{}", "{'a':1}", "{'a':1,'b':2}"],
};
const types = Object.keys(pools);
const numberTypes = types.slice(0, types.indexOf("date"));

/** `a` and `b` are arrays of the same type T, `c` one of numbers of any type, `e` is of type T, and `n` and `m` are small integers. */
const templates: readonly string[] = [
	...["distinct", "uniq", "enumerate", "enumerate_uniq", "enumerate_dense", "reverse", "compact", "sort", "reverse_sort"].map(one),
	...["pop_back", "pop_front", "flatten", "min", "max", "enumerate_uniq_ranked", "enumerate_dense_ranked", "string_concat"].map(one),
	...["exists", "all", "count", "filter", "first", "last", "first_index", "last_index", "first_or_null", "fill", "split"].map(one),
	...["sum", "avg", "product", "cum_sum", "cum_sum_non_negative", "difference", "min", "max", "exists", "all", "count"].map(number),
	...["concat", "intersect", "jaccard_index", "enumerate_uniq", "uniq", "zip", "enumerate_dense"].map((name) => `array_${name}(a, b)`),
	...["has_all(a, b)", "has_any(a, b)", "has_substr(a, b)", "has(a, e)", "index_of(a, e)", "count_equal(a, e)", "a = b", "a < b"],
	...["array_push_back(a, e)", "array_push_front(a, e)", "array_push_back(a, c[1])", "array_push_back(a, NULL)", "[e, a[1]]"],
	...["a[n]", "a[-n]", "a[m]", "array_resize(a, n)", "array_resize(a, m, e)", "array_resize(a, -n)", "array_slice(a, n)", "a[1] = e"],
	...["array_slice(a, m)", "array_slice(a, n, m)", "array_slice(a, m, n)", "array_slice(a, m, -n)", "array_slice(a, null_if(n, 2), m)"],
	...["array_partial_sort(n, a)", "array_partial_reverse_sort(n, a)", "array_with_constant(n, e)", "array_enumerate_uniq_ranked(1, a, 1)"],
	...["array_string_concat(a, ',')", "array_string_concat(c)", "(a, e).2", "tuple_element((a, e), 1)", "array_concat(a, [e], b)"],
	...["array_map(x -> x, a)", "array_map((x, y) -> (y, x), a, b)", "array_map(x -> [x, e], a)", "array_map(x -> n, a)"],
	...["array_filter(x -> x = e, a)", "array_filter((x, i) -> i % 2 = 1, a, array_enumerate(a))", "array_exists(x -> x = e, a)"],
	...["array_all(x -> x != e, a)", "array_count(x -> x > e, a)", "array_count(x -> x = e or null, a)", "array_sum(x -> x + n, c)"],
	...["array_first(x -> x != e, a)", "array_last(x -> x != e, a)", "array_first_index(x -> x = e, a)", "array_last_index(x -> x = e, a)"],
	...["array_first_or_null(x -> x > e, a)", "array_last_or_null(x -> x > e, a)", "array_fill(x -> x != e, a)"],
	...[
		"array_reverse_fill(x -> x != e, a)",
		"array_split(x -> x = e, a)",
		"array_reverse_split((x, i) -> i % 3 = n, a, array_enumerate(a))",
	],
	...[
		"array_sort(x -> x = e, a)",
		"array_sort((x, y) -> y, a, array_reverse(a))",
		"array_reverse_sort((x, i) -> i % 3, a, array_enumerate(a))",
	],
	...[
		"array_partial_sort((x, i) -> -i, n, a, array_enumerate(a))",
		"array_min(x -> -x, c)",
		"array_max(x -> x * 2, c)",
		"array_avg(x -> x + 1, c)",
	],
	...[
		"array_product(x -> x / 2, c)",
		"array_cum_sum(x -> x + 1, c)",
		"array_difference(x -> x * 2, c)",
		"array_zip(a, array_enumerate(a))",
	],
	...["array_fold((s, x) -> s + x, c, to_float64(0))", "array_fold((s, x) -> array_push_back(s, x), a, array_slice(a, 1, 0))"],
	...[
		"array_reduce('sum', c)",
		"array_reduce('uniq', a)",
		"array_reduce('group_array', a)",
		"array_reduce('max', a)",
		"array_reduce('any', a)",
	],
	...[
		"array_reduce_in_ranges('sum', [(1, 2), (m, 3), (n, n)], c)",
		"array_reduce('count', a)",
		"array_reduce('avg_if', c, array_map(x -> x > 0, c))",
	],
	...[
		"map_from_arrays(a, array_enumerate(a))",
		"map_cast(e, n, a[1], 5)[e]",
		"map_keys(map_cast(e, c))",
		"map_contains(map_cast(e, 1), a[1])",
	],
	...[
		"map_update(map_cast(e, 1, a[1], 2), map_cast(b[1], 3))",
		"map_add(map_cast(e, 1, a[1], 2), map_cast(b[1], 3))",
		"map_sort(map_cast(e, 1, a[1], 2))",
	],
	...[
		"map_subtract(([e], [n]), (a, array_enumerate(a)))",
		"map_populate_series([n, 5], [1, 2], m)",
		"map_apply((k, v) -> (v, k), map_cast(e, n))",
	],
	...["map_filter((k, v) -> k = e, map_cast(e, 1, a[1], 2))", "map_concat(map_cast(e, 1), map_cast(a[1], 300))"],
	...[
		"l1_norm(c)",
		"l2_norm(c)",
		"linf_norm(c)",
		"lp_norm(c, 3)",
		"l2_distance(c, array_reverse(c))",
		"cosine_distance(c, array_reverse(c))",
	],
	...[
		"l1_norm((c[1], n))",
		"dot_product((c[1], n), (n, c[2]))",
		"tuple_plus((c[1], n), (n, c[2]))",
		"tuple_divide_by_number((c[1], n), m)",
	],
	...["tuple_hamming_distance((a[1], b[1]), (b[1], e))", "tuple_to_name_value_pairs((a, b))", "l2_normalize((c[1], 3))"],
	...[
		"array_auc(c, array_map(x -> x > 0, c))",
		"array_auc(array_map(x -> x % 5, range(m * 20)), array_map(x -> x % 3, range(m * 20)))",
		"range(n, m)",
		"range(m, n, 2)",
		"range(n)",
		"array_with_constant(n, a)",
		"array_flatten([a, b])",
	],
	...["a[c[1]]", "array_slice(a, c[1], c[2])", "map_values(map_from_arrays(a, array_enumerate(a)))", "map_cast(e, 1) = map_cast(a[1], 1)"],
	...[
		"array_reduce('sum_if', c, array_map(x -> x > 1, c))",
		"array_reduce('group_uniq_array', array_slice(a, 1, 1))",
		"flatten_tuple((a, (e, n)))",
	],
	...[
		"initialize_aggregation('sum_state', c[1])",
		"finalize_aggregation(initialize_aggregation('max_state', e))",
		"array_map((x, i) -> x = a[i], a, array_enumerate(a))",
	],
	...["array_map(x -> array_map(y -> (x, y), b), a)", "array_map(x -> array_count(y -> y = x, a), b)", "array_filter(x -> has(b, x), a)"],
	...[
		"array_sort(x -> (x = e, x), a)",
		"array_sort((x, y) -> -y, a, array_map(x -> x = e, a))",
		"array_concat(a, array_filter(x -> not has(a, x), b))",
	],
	...["bitmask_to_array(n)", "bit_positions_to_array(m)", "bitmap_to_array(bitmap_build(c))", "bitmap_cardinality(bitmap_build(a))"],
	...[
		"array_concat(a, c)",
		"array_intersect(a, c)",
		"has_any(a, c)",
		"[a, b]",
		"(a, c, e, n)",
		"if(n = 1, a, b)",
		"validate_nested_array_sizes(1, a, b)",
	],
];

function one(name: string): string {
	return `array_${name}(a)`;
}

function number(name: string): string {
	return `array_${name}(c)`;
}

const only = new RegExp(process.env.ONLY ?? "");
const chosen = templates.filter((template) => only.test(template));

function list(random: Random, type: string): string {
	const length = random.once(4) ? random.below(20) : random.below(5);
	return `[${Array.from({ length }, () => value(random, type)).join(", ")}]`;
}

function value(random: Random, type: string): string {
	const text = random.pick(pools[type]!);
	// Large numbers would be read as floats, but text is read as what the column has.
	return /^(u?int(128|256)|decimal.*)$/.test(type) ? `'${text}'` : text;
}

await compareRandom((random) => {
	const call = random.pick(chosen);
	const type = random.pick(types);
	const numbers = random.pick(numberTypes);
	const escape = (text: string): string => text.replaceAll("'", "\\'");
	const all: Record<string, { type: string; make: () => string }> = {
		a: { type: `array(${type})`, make: () => list(random, type) },
		b: { type: `array(${type})`, make: () => list(random, type) },
		c: { type: `array(${numbers})`, make: () => list(random, numbers) },
		e: { type, make: () => value(random, type) },
		n: { type: "uint8", make: () => String(random.below(6)) },
		m: { type: "int16", make: () => String(random.below(9) - 4) },
	};
	const columns = Object.entries(all).filter(([name]) => new RegExp(`\\b${name}\\b`).test(call));
	const constants = columns.filter(() => random.once(4));
	const used = columns.filter((column) => !constants.includes(column));
	const rows = Array.from({ length: 1 + random.below(6) }, (_, row) => `(${[row, ...used.map(([, { make }]) => make())].join(", ")})`);
	// Nulls cannot be put into low_cardinality columns directly.
	const plain = (type: string): string => type.replace(/low_cardinality\((.*?\)?)\)/, "$1");
	const structure = used.map(([name, { type }]) => `, ${name} ${plain(type)}`).join("");
	const values = `values('row uint8${escape(structure)}', ${rows.join(", ")})`;
	const cast = (name: string, type: string): string => (plain(type) === type ? name : `CAST(${name}, '${escape(type)}') AS ${name}`);
	const isPlain = used.every(([, { type }]) => plain(type) === type);
	const source = isPlain ? values : `(SELECT ${["row", ...used.map(([name, { type }]) => cast(name, type))].join(", ")} FROM ${values})`;
	const withs = constants.map(([name, { type, make }]) => `CAST(${make()}, '${escape(type)}') AS ${name}`);
	return {
		sql: `${withs.length > 0 ? `WITH ${withs.join(", ")} ` : ""}SELECT ${call} AS r, to_type_name(r) FROM ${source} ORDER BY row`,
		settings: {},
	};
});
