/** Schemas of Protobuf with rows to write and messages to read. All have a message `M`. */
export interface ProtobufCase {
	/** Without `syntax` in it, it is of proto3. */
	readonly schema: string;
	readonly message?: string;
	readonly format?: string;
	readonly settings?: Readonly<Record<string, string>>;
	/** What stands behind `select`. */
	readonly writes?: readonly string[];
	/** Structures with the bytes to read into them, in hex. */
	readonly reads?: readonly (readonly [structure: string, hex: string])[];
}

const every = `message M {
	int32 i32 = 1; sint32 s32 = 2; uint32 u32 = 3; int64 i64 = 4; sint64 s64 = 5; uint64 u64 = 6; fixed32 f32 = 7; sfixed32 sf32 = 8;
	fixed64 f64 = 9; sfixed64 sf64 = 10; float fl = 11; double db = 12; bool b = 13; string s = 14; bytes by = 15; E e = 16; Sub m = 17;
	message Sub { int32 x = 1; int32 y = 2; }
	repeated int32 ri = 18; repeated Sub rm = 19; repeated string rs = 20; map<string, int32> mp = 21; repeated E re = 22;
	optional int32 oi = 23; optional string os = 24; repeated double rd = 25; map<int32, Sub> mm = 26;
}
enum E { ea = 0; eb = 1; ec = 300; }`;

const fields = ["i32", "s32", "u32", "i64", "s64", "u64", "f32", "sf32", "f64", "sf64", "fl", "db", "b", "s", "by", "e", "m", "oi", "os"];

/** Values of all types, among them those at the limits of others. */
const values = [
	...["0", "1", "255", "300"].map((value) => `to_uint16(${value})`),
	...["-1", "0", "5", "127"].map((value) => `to_int8(${value})`),
	...["to_uint32(4294967295)", "to_uint64('18446744073709551615')", "to_int64('-9223372036854775808')", "to_int32(-2147483648)"],
	...["to_uint128('340282366920938463463374607431768211455')", "to_int128('-5')", "to_uint256('18446744073709551616')", "to_int256('-1')"],
	...[
		"to_float32(1.5)",
		"to_float32(-0.1)",
		"to_float64(1e300)",
		"to_float64(-9e18)",
		"to_float64(4294967296)",
		"to_float64(-0.0)",
		"nan",
		"inf",
	],
	...["'x'", "''", "'12x'", "'-7'", "'99999999999'", "'1.25'", "'true'", "'false'", "'eb'", "'2020-01-02'", "to_fixed_string('1', 3)"],
	...["to_decimal32(-5.5, 1)", "to_decimal64('1234567890.125', 3)", "to_decimal128('1', 30)", "to_decimal256('99999999999999999999', 5)"],
	...["to_date('2020-01-02')", "to_date32('2020-01-02')", "to_datetime('2020-01-02 03:04:05', 'Asia/Tokyo')"],
	...["to_datetime64('2020-01-02 03:04:05.678', 3, 'Asia/Tokyo')", "to_datetime64('1960-01-02 03:04:05', 0)"],
	...["to_ipv4('200.1.2.3')", "to_ipv6('fe80::1')", "to_uuid('61f0c404-5cb3-11e7-907b-a6006ad3dba0')", "true", "false"],
	...[
		"cast('eb', 'enum8(\\'eb\\' = 5, \\'zz\\' = 1)')",
		"cast('zz', 'enum16(\\'eb\\' = 5, \\'zz\\' = 300)')",
		"cast('q', 'enum8(\\'q\\' = 7)')",
	],
	...[
		"to_interval_day(3)",
		"to_nullable(3)",
		"cast(null, 'nullable(int32)')",
		"cast('ab', 'low_cardinality(string)')",
		"[1]",
		"(1, 2)",
		"map_cast('a', 1)",
	],
	...[
		"tuple_cast(3)",
		"array_reduce('sum_state', [3])",
		"cast((4, 5), 'tuple(x int32, y int32)')",
		"cast((4, 5), 'tuple(y int32, z string)')",
	],
];

const lists = [
	...[
		"[1, 2, 3]",
		"cast([], 'array(int32)')",
		"[[1, 2], [3]]",
		"['a', '']",
		"[null, 5]",
		"(1, 2, 3)",
		"(1, 'x')",
		"map_cast(1, 2)",
		"7",
		"[(1, 2), (3, 4)]",
	],
	...[
		"cast([(1, 2), (3, 4)], 'array(tuple(x int32, y int32))')",
		"cast([(1, 2)], 'array(tuple(y int32, q int32))')",
		"map_cast('k', 5, 'l', 0)",
	],
	...["map_cast(3, cast((1, 2), 'tuple(x int32, y int32)'))", "['ea', 'ec']", "[cast('ea', 'enum8(\\'ea\\' = 1)')]", "[1.5, 0, nan]"],
	...["cast(['a', 'b', 'a'], 'array(low_cardinality(string))')", "cast((1, 2), 'tuple(x int32, y int32)')", "tuple_cast([1, 2])"],
];

/** Bytes that a field can have, by its number, as they would be written by others. */
const inputs: Readonly<Record<string, readonly string[]>> = {
	i32: ["08ffffffffffffffffff01", "08ff01", "0805", "0800", "08ffffffff07", "0801 0802", "0a0101"],
	u32: ["18ffffffffffffffffff01", "18ff01", "1801", "18ffffffff0f"],
	s64: ["2801", "28ffffffffffffffffff01", "2802"],
	f32: ["3dffffffff", "3d01000000"],
	sf64: ["51ffffffffffffffff", "510100000000000000"],
	fl: ["5d0000c03f", "5d0000807f", "5d0000c07f", "5d000000cf", "5dcdcccc3d"],
	db: ["61000000000000f87f", "61000000000000f03f", "6100000000000000c0", "619a9999999999b93f", "61000000000000f07f"],
	b: ["6800", "6801", "6805"],
	s: ["7200", "720178", "720131", "720474727565", "7203312e35", "72026561", "720a323032302d30312d3032", "7204deadbeef"],
	by: ["7a10000102030405060708090a0b0c0d0e0f"],
	e: ["800100", "800101", "8001ac02", "800105"],
	m: ["8a010408011002", "8a0100", "8a0102 0801 8a0102 1002", "8a01041a021002"],
};
const structures = [
	...["bool", "uint8", "int8", "uint16", "int16", "uint32", "int32", "uint64", "int64", "uint128", "int128", "uint256", "int256"],
	...[
		"float32",
		"float64",
		"decimal(9, 2)",
		"decimal(18, 9)",
		"decimal(38, 3)",
		"decimal(70, 3)",
		"string",
		"fixed_string(4)",
		"uuid",
		"ipv4",
		"ipv6",
	],
	...[
		"date",
		"datetime('Asia/Tokyo')",
		"datetime64(3, 'Asia/Tokyo')",
		"datetime64(0)",
		"interval_day",
		"nullable(int32)",
		"nullable(string)",
	],
	...["low_cardinality(string)", "low_cardinality(nullable(string))", "enum8('eb' = 5, 'ea' = 1)", "enum16('ec' = 1000)", "enum8('x' = 5)"],
	...[
		"tuple(x int32, y string)",
		"tuple(y uint8, q string)",
		"tuple(int32)",
		"tuple(x array(int32), y nullable(int32))",
		"aggregate_function(sum, uint64)",
	],
	...["array(int32)", "map_cast(string, int32)"],
];
const listInputs: Readonly<Record<string, readonly string[]>> = {
	ri: ["", "9201 0101", "9201 03010203", "9001 05 9001 06", "9001 05 9201 020708 9001 09"],
	rm: ["", "9a0102 0801", "9a0104 08011002 9a0100 9a0102 1007", "9a0102 0801 08 07 9a0102 1003"],
	rs: ["a20100", "a20101 61 a20102 6263"],
	mp: ["", "aa0105 0a01611005", "aa0103 0a0161 aa0102 1007", "aa0105 0a01611005 aa0105 0a01611006"],
	re: ["b20102 0001", "b00101 b001ac02", "b00107"],
	mm: ["d20108 0803 1204 0801 1002", "d20102 0803", "d20100"],
	rd: ["ca0110 000000000000f03f 0000000000000040", "c901 000000000000f03f"],
};
const listStructures = [
	...[
		"array(int32)",
		"array(string)",
		"array(nullable(int32))",
		"array(array(int32))",
		"tuple(int32, int32, int32)",
		"tuple(a string, b int8)",
		"int32",
	],
	...[
		"array(tuple(x int32, y int32))",
		"array(tuple(y string))",
		"map_cast(string, int32)",
		"map_cast(int32, tuple(x int32, y int32))",
		"map_cast(string, tuple(y int8))",
	],
	...[
		"array(enum8('ea' = 1, 'eb' = 2))",
		"array(float32)",
		"map_cast(low_cardinality(string), nullable(int32))",
		"array(low_cardinality(string))",
	],
	...["tuple(array(int32))", "array(tuple(key string, value int32))", "array(tuple(int32, int32))"],
];

const wrappers = `import "google/protobuf/wrappers.proto";
message M { google.protobuf.StringValue s = 1; google.protobuf.Int32Value i = 2; repeated google.protobuf.Int64Value r = 3; int32 n = 4;
	Inner m = 5; message Inner { google.protobuf.BoolValue b = 1; } }`;
const nested = `message M { message A { int32 b = 1; string c = 2; D d = 3; message D { int32 e = 1; repeated int32 f = 2; } }
	A a = 1; repeated A n = 2; int32 a_b_c = 3; string name_of_it = 4; map<string, A> mm = 5; }`;
const proto2 = `syntax = "proto2";
message M { required int32 r = 1; optional int32 o = 2 [default = -7]; optional string s = 3 [default = "ab\\n"]; repeated int32 p = 4 [packed = true];
	repeated int32 u = 5; optional E e = 6 [default = y]; enum E { x = 1; y = 2; } optional group G = 7 { optional int32 a = 1; repeated group H = 2 { optional int32 b = 1; } }
	optional double d = 8 [default = inf]; optional bool b = 9 [default = true]; optional bytes by = 10 [default = "\\001\\xff"]; optional uint64 big = 11 [default = 18446744073709551615]; }`;

export const cases: readonly ProtobufCase[] = [
	...fields.map((field) => ({
		schema: every,
		writes: values.map((value) => `${value} as ${field}`),
		reads: (inputs[field] ?? []).flatMap((hex) => structures.map((type) => [`${field} ${type}`, hex] as const)),
	})),
	...Object.entries(listInputs).map(([field, all]) => ({
		schema: every,
		writes: lists.map((value) => `${value} as ${field}`),
		reads: all.flatMap((hex) => listStructures.map((type) => [`${field} ${type}`, hex] as const)),
	})),
	{
		schema: every,
		writes: [
			"1 as x",
			"1 as i32, 2 as I32",
			"1 as i32, 'q' as nothing_like_it, 2 as u32",
			"1 as `m.x`, 2 as `m.y`",
			"1 as m_x, 'z' as s, 2 as m_y",
			"[1, 2] as `rm.x`, [3, 4] as `rm.y`",
			"[1, 2] as `rm.x`, [3] as `rm.y`",
			"[1, 2] as `rm.x`, 7 as `rm.y`",
			"['a', 'b'] as `mp.key`, [1, 2] as `mp.value`",
			"['a', 'b'] as `mp.keys`, [1, 2] as `mp.values`",
			"1 as `m.z`",
			"cast((1, 2), 'tuple(z int32, x int32)') as m, 5 as `m.y`",
			"number as i32, to_string(number) as s from numbers(5)",
			"number as i32 from numbers(5) where number > 7",
		],
		reads: [
			["i32 int32, zz string, u32 uint8", "0805 1807"],
			["`m.x` int32, `m.y` int32", "8a010408011002"],
			["`rm.x` array(int32), `rm.y` array(int32)", "9a0104 08011002 9a0100"],
			["`rm.x` array(int32), `rm.q` array(int32)", "9a0104 08011002 9a0100"],
			["`rm.x` array(int32), `rm.q` array(array(string)), i32 int32, `rm.y` array(int32)", "9a0104 08011002 9a0100"],
			["`mp.key` array(string), `mp.value` array(int32)", "aa0105 0a01611005"],
			["i32 int32", "0805 0b 0801 0c 1007"],
			["i32 int32", "0805 0c"],
			["i32 int32", "0805 0f"],
			["i32 int32", "0805 f2"],
			["i32 int32", "7a05 0101"],
			["i32 int32", "3a"],
			["zz int32", "0805"],
			["i32 int32, u32 uint32", "8580808080808080808001 05 0801"],
		],
	},
	{
		schema: every,
		format: "Protobuf",
		writes: [
			"number as i32, repeat('ab', number * 30) as s, range(number) as ri from numbers(9)",
			"number as i32 from numbers(5) where number > 7",
		],
		reads: [
			["i32 int32, s string", ""],
			["i32 int32, s string", "00"],
			["i32 int32, s string", "02 0801 00 05 0802 720178"],
			["i32 int32, s string", "02 0801 00 05 0802 7201"],
			["i32 int32, s string", "02 0801 03 0802 72"],
			["i32 int32, s string", "05 0801"],
			["i32 int32, s string", "8080808080808080808080"],
			["i32 int32, s string", "02 080102 0802"],
			["i32 int32, s string", "01 0801"],
		],
	},
	{
		schema: `message Envelope { message M { int32 a = 1; string b = 2; Sub s = 3; message Sub { repeated int32 c = 1; } } repeated M m = 1; }`,
		format: "ProtobufList",
		writes: [
			"number as a, repeat('ab', number * 30) as b, range(number) as `s.c` from numbers(9)",
			"number as a from numbers(5) where number > 7",
		],
		reads: [
			["a int32, b string", ""],
			["a int32, b string", "04 0a02 0801"],
			["a int32, b string", "08 0a02 0801 0a02 0802"],
			["a int32, b string", "02 0a00"],
			["a int32, b string", "05 0a02 0801"],
			["a int32, b string", "03 0a02 0801"],
			["a int32, b string", "04 1202 0801"],
			["a int32, b string", "04 0a03 0801"],
		],
	},
	{ schema: "message Envelope { int32 M = 1; }", format: "ProtobufList", writes: ["1 as a"] },
	{ schema: "message M { int32 a = 1; }", format: "ProtobufList" },
	...["0", "1"].map((flag) => ({
		schema: wrappers,
		settings: { input_format_protobuf_flatten_google_wrappers: flag, output_format_protobuf_nullables_with_google_wrappers: flag },
		writes: [
			"'a' as s, 5 as i",
			"'' as s, 0 as i, 0 as n",
			"to_nullable('') as s, cast(null, 'nullable(int32)') as i",
			"cast('a', 'nullable(string)') as `s.value`, 6 as `i.value`",
			"[1, 0, 3] as r",
			"[1, null, 0] as r",
			"[1, 0, 3] as `r.value`",
			"cast(tuple_cast('x'), 'tuple(value string)') as s",
			"true as `m.b`",
			"cast(tuple_cast(null), 'tuple(b nullable(bool))') as m",
			"cast(tuple_cast(cast(tuple_cast(0), 'tuple(value nullable(bool))')), 'tuple(b tuple(value nullable(bool)))') as m",
		],
		reads: [
			["s string, i int32", "0a030a0161 1202 0805"],
			["s nullable(string), i nullable(int32), n nullable(int32)", "0a00 1202 0805"],
			["s nullable(string), i nullable(int32), n nullable(int32)", "2005"],
			["`s.value` nullable(string), `i.value` int32", "0a00 1200"],
			["r array(int32)", "1a020805 1a00"],
			["r array(nullable(int32))", "1a020805 1a00"],
			["`r.value` array(int32)", "1a020805 1a00"],
			["s tuple(value nullable(string)), i tuple(value int32)", "0a00 1200"],
			["m tuple(b nullable(bool))", "2a020a00"],
			["m tuple(b nullable(bool))", "2a00"],
			["`m.b` nullable(bool), s low_cardinality(nullable(string))", "2a020a00 0a00"],
		] as const,
	})),
	{
		schema: nested,
		writes: [
			"1 as `a.b`, 'x' as `a.c`, 5 as `a.d.e`, [1, 2] as `a.d.f`",
			"1 as a_b, 'x' as a_c, 5 as a_d_e",
			"1 as a_b_c",
			"1 as a_b_c, 2 as `a.b`, 3 as `a.b.c`",
			"cast((1, 'x', (5, [1, 2])), 'tuple(b int32, c string, d tuple(e int32, f array(int32)))') as a",
			"cast((1, 5), 'tuple(b int32, `d.e` int32)') as a",
			"[1, 2] as `n.b`, ['a', 'b'] as `n.c`, [3, 4] as `n.d.e`, [[1], [2, 3]] as `n.d.f`",
			"[1, 2] as `n.b`, ['a', 'b'] as `n.c`, [3] as `n.d.e`",
			"[1, 2] as `n.d.f`",
			"map_cast('k', cast((1, 'x'), 'tuple(b int32, c string)')) as mm",
			"['k'] as `mm.key`, [1] as `mm.value.b`, ['x'] as `mm.value.c`",
			"['k'] as mm_key, [1] as mm_value_b",
			"'a' as name_of, 'b' as name_of_it",
			"'a' as name_of_it_too",
			"1 as aa, 2 as a",
			"0 as `a.b`, '' as `a.c`, 0 as `a.d.e`",
			"[0, 1] as `n.d.e`",
			"[[0], [1]] as `n.d.e`",
			"[([(1, [1, 2])], 'y')]::array(tuple(d array(tuple(e int32, f array(int32))), c string)) as n",
		],
		reads: [
			["`a.b` int32, `a.c` string, `a.d.e` int32, `a.d.f` array(int32)", "0a0b 0801 120178 1a04 0805 1202 0102"],
			["`a.b` int32, `a.c` string, `a.d.e` int32, `a.d.f` array(int32)", "0a02 0801 0a03 120179"],
			[
				"`n.b` array(int32), `n.c` array(string), `n.d.e` array(int32), `n.d.f` array(array(int32))",
				"1202 0801 120b 0801 120178 1a04 0805 1201 01",
			],
			["n array(tuple(b int32, c string, d tuple(e int32, f array(int32))))", "1202 0801 120b 0801 120178 1a04 0805 1201 01"],
			["n array(tuple(b int32, q string, `z.a` array(int32), d tuple(f array(int32))))", "1202 0801 120b 0801 120178 1a04 0805 1201 01"],
			["mm map(string, tuple(b int32, c string))", "2a08 0a016b 1203 120178"],
			["`mm.key` array(string), `mm.value.b` array(int32)", "2a08 0a016b 1203 120178"],
			["a_b_c int32", "1805"],
			["`a.b.c` int32, a tuple(b int32)", "1805 0a020801"],
		],
	},
	{
		schema: proto2,
		writes: [
			"1 as r",
			"1 as o",
			"0 as r, 0 as o, '' as s, [1, 2] as p, [1, 2] as u",
			"0 as r, cast([], 'array(int32)') as p, cast([], 'array(int32)') as u",
			"0 as r, 'x' as e",
			"0 as r, 5 as `g.a`, [1, 2] as `g.h.b`",
			"0 as r, cast(tuple_cast(5), 'tuple(a int32)') as g",
		],
		reads: [
			["r int32, o int32, s string, e string, d float64, b bool, by string, big uint64", ""],
			["r int32, o int32, s string, e string, d float64, b bool, by string, big uint64", "0801"],
			["r string, o string, e enum8('Y' = 5), d string, b string, big string", "0801"],
			["r int32, o uint8", "0801"],
			["r int32, o nullable(int32), s nullable(string)", "0801"],
			["r int32, big int32", "0801"],
			["r int32, d float32", "0801"],
			["r int32, o decimal(9, 2), b decimal(9, 2), d decimal(9, 2)", "0801"],
			["r int32, o decimal(9, 2), b decimal(9, 2)", "0801"],
			["r int32, s int32", "0801"],
			["r int32, s fixed_string(5), e fixed_string(1), by low_cardinality(string)", "0801"],
			["r int32, s fixed_string(5), e low_cardinality(fixed_string(1)), by low_cardinality(string)", "0801 0801"],
			["p array(int32), u array(int32)", "2001 2002 2801 2a020304"],
			["`g.a` int32, `g.h.b` array(int32)", "3b 0805 13 0801 14 13 14 3c"],
			["g tuple(a int32, h array(tuple(b int32)))", "3b 0805 13 0801 14 13 14 3c 3b 0806 13 0807 14 3c"],
		],
	},
];
