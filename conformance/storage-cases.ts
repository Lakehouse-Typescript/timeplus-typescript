/** Tables with rows for {@link ./storage-parts.ts}. */
export interface StorageCase {
	readonly name: string;
	/** In brackets. */
	readonly columns: string;
	readonly engine?: string;
	/** Keys and settings. */
	readonly rest: string;
	readonly select: string;
	/** Settings of the `INSERT`. */
	readonly settings?: Record<string, string>;
	/** Columns and subcolumns that are read one by one. */
	readonly columnsRead?: readonly string[];
	/** The server cannot load such parts again, not even its own. */
	readonly losesParts?: boolean;
}

const wide = "min_bytes_for_wide_part = 0, min_rows_for_wide_part = 0";

/** Types with an expression over `number`. */
const types: readonly (readonly [type: string, value: string, ...subcolumns: string[]])[] = [
	["uint8", "number % 7"],
	["int16", "to_int16(number) - 50"],
	["uint64", "number * 1234567"],
	["uint128", "to_uint128(number) * 12345678901234567890"],
	["int256", "to_int256(number) - 100"],
	["float32", "number / 3"],
	["float64", "if(number % 5 = 0, nan, number / 7)"],
	["bool", "number % 3 = 0"],
	["decimal(9, 2)", "to_decimal32(number, 2)"],
	["decimal(38, 10)", "to_decimal128(number / 7, 10)"],
	["date", "to_date('2024-01-01') + number"],
	["date32", "to_date32('1960-01-01') + number"],
	["datetime", "to_datetime('2024-01-01 00:00:00', 'UTC') + number * 1000"],
	["datetime64(3)", "to_datetime64('2024-01-01 00:00:00.123', 3, 'UTC') + number"],
	["string", "repeat(to_string(number), number % 5)"],
	["fixed_string(4)", "to_fixed_string(to_string(number % 1000), 4)"],
	["uuid", "to_uuid(concat('00000000-0000-0000-0000-', left_pad(to_string(number), 12, '0')))"],
	["ipv4", "to_ipv4('10.0.0.1')"],
	["ipv6", "to_ipv6('::1')"],
	["enum8('a' = 1, 'b' = 2)", "if(number % 2 = 0, 'a', 'b')"],
	["nullable(uint32)", "if(number % 3 = 0, null, number)", "null"],
	["nullable(string)", "if(number % 3 = 0, null, to_string(number))", "null"],
	["low_cardinality(string)", "to_string(number % 10)"],
	["low_cardinality(nullable(string))", "if(number % 4 = 0, null, to_string(number % 10))"],
	["array(uint32)", "range(number % 5)", "size0"],
	["array(array(string))", "[[to_string(number)], []]", "size0"],
	["array(nullable(int8))", "[1, null, number % 100]", "size0"],
	["array(low_cardinality(string))", "[to_string(number % 3), 'x']"],
	["tuple(uint8, string)", "(number % 9, to_string(number))", "1", "2"],
	["tuple(a uint8, b array(string))", "(number % 9, [to_string(number)])", "a", "b", "b.size0"],
	["map(string, uint64)", "map_cast('a', number, 'b', 2)", "keys", "values", "size0"],
	["map(low_cardinality(string), array(uint8))", "map_cast('a', [number % 3])", "keys"],
];

const typeCases = types.flatMap(([type, value, ...subcolumns]): StorageCase[] =>
	["compact", "wide"].map((kind) => ({
		name: `${kind} ${type}`,
		columns: `(k uint32, v ${type})`,
		rest: `ORDER BY k SETTINGS index_granularity = 10${kind === "wide" ? `, ${wide}` : ""}`,
		select: `SELECT to_uint32(number), CAST(${value}, '${type.replaceAll("'", "\\'")}') FROM numbers(95)`,
		columnsRead: subcolumns.map((name) => `v.${name}`),
	})),
);

const many = "k uint32, a string, b nullable(int32), c low_cardinality(string), d array(uint16)";
const manySelect = (rows: number, order = "number"): string =>
	`SELECT to_uint32(${order}), to_string(number), if(number % 5 = 0, null, to_int32(number)), to_string(number % 50), CAST(range(number % 4), 'array(uint16)') FROM numbers(${rows})`;

export const storageCases: readonly StorageCase[] = [
	{
		name: "first",
		columns:
			"(k uint32, v string, n nullable(float64), a array(low_cardinality(string)), d date DEFAULT to_date('2024-01-02'), INDEX i v TYPE bloom_filter GRANULARITY 1)",
		rest: "PARTITION BY k % 2 ORDER BY k SETTINGS index_granularity = 4",
		select:
			"SELECT to_uint32(number), to_string(number * 7), if(number % 3 = 0, null, number / 2), [to_string(number % 3)], to_date('2024-01-02') FROM numbers(20)",
	},
	...typeCases,
	{ name: "sorted", columns: `(${many})`, rest: "ORDER BY (c, k)", select: manySelect(30000, "(number * 7919) % 30011") },
	{
		name: "wide sorted",
		columns: `(${many})`,
		rest: `ORDER BY (c, k) SETTINGS ${wide}`,
		select: manySelect(30000, "(number * 7919) % 30011"),
	},
	{
		name: "bytes granularity",
		columns: `(${many})`,
		rest: `ORDER BY k SETTINGS ${wide}, index_granularity_bytes = 5000`,
		select: manySelect(3000),
	},
	{
		name: "bytes granularity compact",
		columns: `(${many})`,
		rest: "ORDER BY k SETTINGS index_granularity_bytes = 5000",
		select: manySelect(3000),
	},
	{
		name: "not adaptive",
		columns: `(${many})`,
		rest: `ORDER BY k SETTINGS ${wide}, index_granularity_bytes = 0, index_granularity = 100`,
		select: manySelect(950),
	},
	{
		name: "compressed marks",
		columns: `(${many})`,
		rest: `ORDER BY k SETTINGS ${wide}, compress_marks = 1, compress_primary_key = 1, index_granularity = 100`,
		select: manySelect(950),
	},
	{
		name: "compressed marks compact",
		columns: `(${many})`,
		rest: "ORDER BY k SETTINGS compress_marks = 1, compress_primary_key = 1, index_granularity = 100",
		select: manySelect(950),
		losesParts: true,
	},
	{
		name: "small blocks",
		columns: `(${many})`,
		rest: `ORDER BY k SETTINGS ${wide}, min_compress_block_size = 100, max_compress_block_size = 1000`,
		select: manySelect(20000),
	},
	{
		name: "sparse",
		columns: "(k uint32, v uint64, s string, t tuple(a uint8, b string))",
		rest: `ORDER BY k SETTINGS ${wide}, ratio_of_defaults_for_sparse_serialization = 0.5, index_granularity = 100`,
		select:
			"SELECT to_uint32(number), if(number % 10 = 0, number, 0), if(number % 20 = 0, 'x', ''), (0, if(number % 3 = 0, 'y', '')) FROM numbers(2000)",
		columnsRead: ["t.a", "t.b"],
	},
	{
		name: "sparse compact",
		columns: "(k uint32, v uint64, s string)",
		rest: "ORDER BY k SETTINGS ratio_of_defaults_for_sparse_serialization = 0.5, index_granularity = 100",
		select: "SELECT to_uint32(number), if(number % 10 = 0, number, 0), if(number % 20 = 0, 'x', '') FROM numbers(2000)",
	},
	{
		name: "codecs",
		columns:
			"(k uint32 CODEC(Delta, LZ4), a uint64 CODEC(DoubleDelta), b float64 CODEC(Gorilla, LZ4), c string CODEC(ZSTD(3)), d datetime CODEC(DoubleDelta, ZSTD), e uint64 CODEC(T64), f string CODEC(NONE), g uint32 CODEC(LZ4HC(9)))",
		rest: `ORDER BY k SETTINGS ${wide}`,
		select:
			"SELECT to_uint32(number), number * 10, number / 3, to_string(number), to_datetime('2024-01-01 00:00:00') + number, number % 1000, to_string(number), to_uint32(number * 3) FROM numbers(10000)",
	},
	{
		name: "codecs compact",
		columns: "(k uint32 CODEC(Delta, LZ4), a uint64 CODEC(DoubleDelta), c string CODEC(ZSTD(3)), e uint64, f string CODEC(NONE))",
		rest: "ORDER BY k SETTINGS index_granularity = 100",
		select: "SELECT to_uint32(number), number * 10, to_string(number), number % 1000, to_string(number) FROM numbers(1000)",
	},
	{
		name: "two codecs compact",
		columns: "(k uint32 CODEC(Delta, LZ4), a uint64, c string)",
		rest: "ORDER BY k SETTINGS index_granularity = 100",
		select: "SELECT to_uint32(number), number * 10, to_string(number) FROM numbers(1000)",
	},
	{
		name: "nested",
		columns: "(k uint32, n nested(a uint8, b string))",
		rest: `ORDER BY k SETTINGS ${wide}, index_granularity = 10`,
		select:
			"SELECT to_uint32(number), CAST(range(number % 4), 'array(uint8)'), array_map(x -> to_string(x), range(number % 4)) FROM numbers(95)",
		columnsRead: ["n.a", "n.b"],
	},
	{
		name: "partition by month",
		columns: "(d date, k uint32, s string)",
		rest: "PARTITION BY to_YYYYMM(d) ORDER BY (k, d)",
		select: "SELECT to_date('2024-01-15') + number, to_uint32(100 - number), to_string(number) FROM numbers(80)",
	},
	{
		name: "partition by tuple",
		columns: "(a uint8, b string, c datetime)",
		rest: "PARTITION BY (a, b, to_date(c)) ORDER BY ()",
		select: "SELECT number % 2, to_string(number % 3), to_datetime('2024-01-01 00:00:00') + number FROM numbers(20)",
	},
	{
		name: "partition by nullable",
		columns: "(k nullable(int32), v string)",
		rest: "PARTITION BY k ORDER BY v SETTINGS allow_nullable_key = 1",
		select: "SELECT if(number % 3 = 0, null, to_int32(number % 3) - 2), to_string(number) FROM numbers(20)",
	},
	{
		name: "nullable key",
		columns: "(k nullable(int32), v string)",
		rest: "ORDER BY (k, v) SETTINGS allow_nullable_key = 1, index_granularity = 3",
		select: "SELECT if(number % 3 = 0, null, to_int32(number % 5) - 2), to_string(number) FROM numbers(20)",
	},
	{
		name: "old syntax",
		columns: "(d date, k uint32, s string)",
		engine: "MergeTree(d, (k, d), 100)",
		rest: "",
		select: "SELECT to_date('2024-01-15') + number, to_uint32(1000 - number), to_string(number) FROM numbers(80)",
	},
	{
		name: "expression key",
		columns: "(k uint32, s string)",
		rest: "ORDER BY (k % 10, sip_hash64(s)) SETTINGS index_granularity = 7",
		select: "SELECT to_uint32(number), to_string(number) FROM numbers(100)",
	},
	{
		name: "primary key prefix",
		columns: "(k uint32, s string)",
		rest: "PRIMARY KEY k ORDER BY (k, s) SETTINGS index_granularity = 7",
		select: "SELECT to_uint32(number % 10), to_string(number) FROM numbers(100)",
	},
	{
		name: "indexes",
		columns:
			"(k uint32, s string, n nullable(int32), a array(string), f float64, INDEX mm (k, n) TYPE minmax GRANULARITY 2, INDEX st (n, s) TYPE set(100) GRANULARITY 3, INDEX st2 k TYPE set(3) GRANULARITY 1, INDEX bf (s, a) TYPE bloom_filter(0.01) GRANULARITY 1, INDEX tb s TYPE tokenbf_v1(256, 2, 0) GRANULARITY 2, INDEX ng s TYPE ngrambf_v1(3, 256, 2, 0) GRANULARITY 1, INDEX hy (k < 50) TYPE hypothesis GRANULARITY 1, INDEX fl f TYPE minmax GRANULARITY 100)",
		rest: "ORDER BY k SETTINGS index_granularity = 10",
		select:
			"SELECT to_uint32(number), concat('word', to_string(number % 17), ' other ', to_string(number)), if(number % 7 = 0, null, to_int32(number)), [to_string(number), 'x'], if(number = 3, nan, number / 3) FROM numbers(95)",
	},
	{
		name: "indexes wide",
		columns:
			"(k uint32, s string, INDEX mm k TYPE minmax GRANULARITY 2, INDEX st s TYPE set(0) GRANULARITY 3, INDEX bf s TYPE bloom_filter GRANULARITY 1)",
		rest: `ORDER BY k SETTINGS index_granularity = 10, ${wide}`,
		select: "SELECT to_uint32(number), concat('word', to_string(number % 17)) FROM numbers(95)",
	},
	{
		name: "ttl",
		columns: "(d datetime, k uint32, v string, w uint64 TTL d + INTERVAL 10 YEAR)",
		rest: "ORDER BY k TTL d + INTERVAL 20 YEAR, d + INTERVAL 15 YEAR DELETE WHERE k = 3, to_date(d) + INTERVAL 1 YEAR RECOMPRESS CODEC(ZSTD(1)), d + INTERVAL 30 YEAR GROUP BY k SET v = max(v)",
		select: "SELECT to_datetime('2024-01-01 00:00:00') + number * 100000, to_uint32(number), to_string(number), number FROM numbers(50)",
	},
	{
		name: "replacing",
		columns: "(k uint32, j uint32, v uint64)",
		engine: "ReplacingMergeTree(v)",
		rest: "ORDER BY k",
		select: "SELECT to_uint32(number % 10), to_uint32(number), (number * 7) % 11 FROM numbers(50)",
	},
	{
		name: "replacing without version",
		columns: "(k uint32, v uint64)",
		engine: "ReplacingMergeTree",
		rest: "ORDER BY k",
		select: "SELECT to_uint32(number % 10), number FROM numbers(50)",
	},
	{
		name: "replacing with odd version",
		columns: "(a uint32, v uint64, b uint32)",
		engine: "ReplacingMergeTree(v)",
		rest: "ORDER BY (a, b)",
		select: "SELECT to_uint32(number % 5), number, to_uint32(number % 10) FROM numbers(50)",
	},
	{
		name: "not optimized",
		columns: "(k uint32, v uint64)",
		engine: "ReplacingMergeTree",
		rest: "ORDER BY k",
		select: "SELECT to_uint32(number % 10), number FROM numbers(50)",
		settings: { optimize_on_insert: "0" },
	},
	{
		name: "collapsing",
		columns: "(k uint32, v uint64, s int8)",
		engine: "CollapsingMergeTree(s)",
		rest: "ORDER BY k",
		select: "SELECT to_uint32(number % 7), number, if(number % 3 = 0, -1, 1)::int8 FROM numbers(50)",
	},
	{
		name: "versioned collapsing",
		columns: "(k uint32, v uint64, s int8)",
		engine: "VersionedCollapsingMergeTree(s, v)",
		rest: "ORDER BY k",
		select: "SELECT to_uint32(number % 7), int_div(number, 14), if(number % 4 < 2, -1, 1)::int8 FROM numbers(50)",
	},
	{
		name: "long names",
		columns: `(k uint32, \`${"long_name_".repeat(14)}\` array(nullable(string)), \`a.b c/d%é\` uint8)`,
		rest: `ORDER BY k SETTINGS ${wide}, replace_long_file_name_to_hash = 1, max_file_name_length = 100`,
		select: "SELECT to_uint32(number), [to_string(number), null], number % 3 FROM numbers(50)",
	},
	{
		name: "row order",
		columns: "(k uint32, a string, b uint8, c nullable(uint8))",
		rest: "ORDER BY k SETTINGS allow_experimental_optimized_row_order = 1",
		select: "SELECT to_uint32(number % 3), to_string(number % 20), number % 4, if(number % 5 = 0, null, number % 2) FROM numbers(200)",
	},
	{
		name: "json",
		columns: "(k uint32, j json)",
		rest: `ORDER BY k SETTINGS ${wide}`,
		select: `SELECT to_uint32(number), concat('{"a":', to_string(number), ',"b":{"c":"', to_string(number), '"}}')::json FROM numbers(50)`,
	},
	{
		name: "variant",
		columns: "(k uint32, v variant(string, uint64))",
		rest: `ORDER BY k SETTINGS ${wide}`,
		select:
			"SELECT to_uint32(number), if(number % 2 = 0, to_string(number)::variant(string, uint64), number::variant(string, uint64)) FROM numbers(50)",
	},
	{
		name: "dynamic",
		columns: "(k uint32, v dynamic)",
		rest: `ORDER BY k SETTINGS ${wide}`,
		select: "SELECT to_uint32(number), if(number % 2 = 0, to_string(number)::dynamic, number::dynamic) FROM numbers(50)",
	},
];
