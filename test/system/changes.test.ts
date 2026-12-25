import assert from "node:assert/strict";
import { test } from "node:test";
import { MemoryFiles } from "../../src/storage/files.ts";
import { TestClient } from "./support.ts";

// All expected values come from Proton 3.0.33.

/** Runs statements in one engine; only those with a second entry have an answer, or an error, that matters. */
async function follow(steps: readonly (readonly [sql: string, expected?: string])[]): Promise<void> {
	const client = new TestClient();
	for (const [sql, expected] of steps) {
		const answer = (await client.run(sql)).replace(/[\da-f]{8}(-[\da-f]{4}){3}-[\da-f]{12}/g, "<uuid>");
		assert.equal(answer, expected ?? "", sql);
	}
}

test("RENAME STREAM of streams that are not there", async () => {
	await follow([
		["RENAME STREAM a TO b", "Code: 60. DB::Exception: Stream `default`.`a` doesn't exist. (UNKNOWN_STREAM)"],
		["RENAME STREAM a TO a"],
		["CREATE STREAM a (x int) ENGINE = Memory"],
		["RENAME STREAM a TO a", "Code: 57. DB::Exception: Memory default.a already exists. (STREAM_ALREADY_EXISTS)"],
	]);
});

test("streams know the views on them, also through table functions and IN", async () => {
	await follow([
		["CREATE STREAM s (a int)"],
		["CREATE VIEW v AS SELECT a FROM table(s)"],
		["CREATE VIEW w AS SELECT 1 AS b WHERE 1 IN s"],
		["SELECT dependencies_table FROM system.tables WHERE name = 's' AND database = 'default'", "['v','w']"],
		["DROP VIEW w"],
		["DETACH VIEW v"],
		["DROP STREAM s"],
	]);
});

test("errors of ALTER", async () => {
	await follow([
		["CREATE STREAM t (a int, b date32) ENGINE = MergeTree ORDER BY a"],
		["CREATE VIEW v AS SELECT b FROM t"],
		[
			"ALTER STREAM t DROP COLUMN b",
			"Code: 524. DB::Exception: Trying to ALTER DROP column b which is referenced by materialized view ['v']. (ALTER_OF_COLUMN_IS_FORBIDDEN)",
		],
		[
			"ALTER STREAM t ADD INDEX i b TYPE bloom_filter GRANULARITY 1",
			"Code: 44. DB::Exception: Unexpected type date32 of bloom filter index. (ILLEGAL_COLUMN)",
		],
		["CREATE STREAM m (a int, b string) ENGINE = MergeTree ORDER BY a"],
		[
			"ALTER STREAM m MATERIALIZE TTL",
			"Code: 80. DB::Exception: Cannot MATERIALIZE TTL as there is no TTL set for stream default.m (<uuid>). (INCORRECT_QUERY)",
		],
		["CREATE STREAM g (a int CODEC(GCD)) ENGINE = Memory", "Code: 432. DB::Exception: Unknown codec family: GCD. (UNKNOWN_CODEC)"],
		["CREATE STREAM e (a int) ENGINE = Memory"],
		["ALTER STREAM e MODIFY SETTING foo = 1", "Code: 115. DB::Exception: Unknown setting foo. (UNKNOWN_SETTING)"],
		["CREATE STREAM s (a int)"],
		[
			"ALTER STREAM s DROP PARTITION (1, 2)",
			"Code: 248. DB::Exception: Wrong number of fields in the partition expression: 2, must be: 1. (INVALID_PARTITION_VALUE)",
		],
		["ALTER STREAM s DETACH PARTITION 'a'", "Code: 53. DB::Exception: Cannot convert string a to type uint32. (TYPE_MISMATCH)"],
		["ALTER STREAM s DROP PART 'a'", "Code: 233. DB::Exception: Unexpected part name: a for format version: 1. (BAD_DATA_PART_NAME)"],
		["DROP STREAM s"],
	]);
});

test("ALTER and DELETE name all columns that are missing, in the order of Proton", async () => {
	const missing = (names: string, text: string, rest: string): string =>
		`Code: 47. DB::Exception: Missing columns: ${names} while processing query: '${text}', required columns: ${rest}. (UNKNOWN_IDENTIFIER)`;
	await follow([
		["CREATE STREAM m (a int, b nullable(int), c string, d int ALIAS a + 1, e int MATERIALIZED a + b) ENGINE = MergeTree ORDER BY a"],
		[
			"ALTER STREAM m UPDATE b = d WHERE 1",
			missing("'d'", "_cast(_cast(d, 'nullable(int32)'), 'nullable(int32)'), a, b", "'d' 'a' 'b', maybe you meant: ['a','a','b']"),
		],
		[
			"ALTER STREAM m UPDATE b = 1, c = yy WHERE zz = 5",
			missing(
				"'yy' 'zz'",
				"_cast(if(zz = 5, _cast(yy, 'string'), c), 'string'), _cast(if(zz = 5, _cast(1, 'nullable(int32)'), b), 'nullable(int32)'), b, a, c",
				"'zz' 'yy' 'c' 'a' 'b', maybe you meant: ['c','a','b']",
			),
		],
		[
			"ALTER STREAM m DELETE WHERE d = 5 AND zz",
			missing(
				"'d' 'zz'",
				"is_zero_or_null((d = 5) AND zz), _row_exists, c, _partition_value, _part_uuid, _part, _part_index, _tp_shard, _partition_id, e, _part_offset, _sample_factor, b, a",
				"'_part_uuid' 'zz' '_row_exists' 'e' 'd' '_partition_value' 'c' '_tp_shard' '_partition_id' '_part' '_part_index' '_sample_factor' '_part_offset' 'b' 'a', maybe you meant: ['e','a','c','b','a']",
			),
		],
		[
			"DELETE FROM m WHERE zz = 5",
			missing("'zz'", "_cast(if(zz = 5, _cast(0, 'uint8'), _row_exists), 'uint8'), _row_exists", "'zz' '_row_exists'"),
		],
		["ALTER STREAM m MODIFY ORDER BY (a, zz + 1, yy, a)", missing("'yy' 'zz'", "a, zz + 1, yy, a", "'a' 'zz' 'yy' 'a' 'zz' 'yy'")],
		["CREATE STREAM n (a int, c int) ENGINE = MergeTree ORDER BY (a, ww)", missing("'ww'", "a, ww", "'a' 'ww' 'a' 'ww'")],
	]);
});

test("columns of parts have the defaults that the table has now", async () => {
	await follow([
		["CREATE STREAM m (a int, b int) ENGINE = MergeTree ORDER BY a"],
		["INSERT INTO m VALUES (1, 2)"],
		["ALTER STREAM m MODIFY COLUMN b DEFAULT 5"],
		["SELECT column, default_kind, default_expression FROM system.parts_columns", "a\t\t\nb\tDEFAULT\t5"],
	]);
});

test("rows that REPLACE PARTITION took away do not come back after a restart", async () => {
	const files = new MemoryFiles();
	const client = new TestClient({ files });
	await client.run(
		"CREATE STREAM none (a int) ENGINE = MergeTree ORDER BY a",
		"CREATE STREAM m (a int) ENGINE = MergeTree ORDER BY a",
		"INSERT INTO m VALUES (1)",
		"INSERT INTO m VALUES (2)",
		"OPTIMIZE STREAM m FINAL",
		"ALTER STREAM m REPLACE PARTITION ID 'all' FROM none",
	);
	assert.equal(await client.run("SELECT count() FROM m"), "0");
	await client.engine.stop();
	const later = new TestClient({ files });
	await later.engine.start();
	assert.equal(await later.run("SELECT count() FROM m"), "0");
	await later.engine.stop();
});

test("a partition that has moved is in one table only, also after a restart", async () => {
	const files = new MemoryFiles();
	const client = new TestClient({ files });
	await client.run(
		"CREATE STREAM m (a int) ENGINE = MergeTree ORDER BY a PARTITION BY a % 2",
		"CREATE STREAM n (a int) ENGINE = MergeTree ORDER BY a PARTITION BY a % 2",
		"CREATE STREAM s (a int)",
		"CREATE STREAM y (a int) ENGINE = Memory",
		"INSERT INTO m SELECT number FROM numbers(6)",
		"INSERT INTO m SELECT number + 6 FROM numbers(6)",
	);
	assert.equal(await client.run("ALTER STREAM m MOVE PARTITION 1 TO TABLE n"), "");
	const stream =
		/^Code: 48\. .*Stream default\.m \(.*\) supports movePartitionToTable only for MergeTree family of table engines\. Got Stream\./;
	assert.match(await client.run("ALTER STREAM m MOVE PARTITION 0 TO TABLE s"), stream);
	const memory = /^Code: 48\. .*Cannot move partition from table default\.m \(.*\) to table default\.y \(.*\) with storage Memory\./;
	assert.match(await client.run("ALTER STREAM m MOVE PARTITION 0 TO TABLE y"), memory);
	const sums = "SELECT (SELECT sum(a) FROM m), (SELECT sum(a) FROM n)";
	assert.equal(await client.run(sums), "30\t36");
	await client.engine.stop();
	const later = new TestClient({ files });
	await later.engine.start();
	assert.equal(await later.run(sums), "30\t36");
	await later.engine.stop();
});

test("defaults that cannot be computed", async () => {
	const client = new TestClient();
	const answer = async (sql: string) => (await client.run(sql)).replace(/_tmp_alter\d+/g, "_tmp_alter<number>");
	const end = "default expression and column type are incompatible";
	assert.equal(
		await answer("CREATE STREAM a (a int, b DEFAULT zz, c int DEFAULT yy, d int DEFAULT b + c) ENGINE = Memory"),
		`Code: 47. DB::Exception: Missing columns: 'yy' 'zz' while processing query: 'zz AS b, _cast(yy AS c_tmp_alter<number>, 'int32') AS c, c_tmp_alter<number>, _cast(b + c AS d_tmp_alter<number>, 'int32') AS d, d_tmp_alter<number>', required columns: 'zz' 'yy' 'zz' 'yy': ${end}. (UNKNOWN_IDENTIFIER)`,
	);
	assert.equal(
		await answer("CREATE STREAM a (a int DEFAULT a) ENGINE = Memory"),
		`Code: 174. DB::Exception: Cyclic aliases: ${end}. (CYCLIC_ALIASES)`,
	);
	assert.equal(
		await answer("CREATE STREAM a (a int, a int8, b int CODEC(FPC)) ENGINE = Memory"),
		"Code: 44. DB::Exception: Cannot add column a: column with this name already exists. (ILLEGAL_COLUMN)",
	);
});

test("ALTER finds types that do not fit before the mutation starts", async () => {
	await follow([
		["CREATE STREAM m (a int, t tuple(int32, string), u uint8) ENGINE = MergeTree ORDER BY a"],
		["INSERT INTO m VALUES (1, (1, 'a'), 7)"],
		[
			"ALTER STREAM m UPDATE u = t WHERE a = 1",
			"Code: 43. DB::Exception: Illegal type tuple(int32, string) of argument of function to_uint8. (ILLEGAL_TYPE_OF_ARGUMENT)",
		],
		["SELECT count() FROM system.mutations", "0"],
	]);
});

test("UPDATE names the key column that comes first in a hash table", async () => {
	const forbidden = (name: string) => `Code: 420. DB::Exception: Cannot UPDATE key column \`${name}\`. (CANNOT_UPDATE_COLUMN)`;
	await follow([
		["CREATE STREAM k (a1 int, b22 int, c6 int, d int) ENGINE = MergeTree ORDER BY (a1, b22, c6, d)"],
		["ALTER STREAM k UPDATE a1 = 1, b22 = 1 WHERE 1", forbidden("b22")],
		["ALTER STREAM k UPDATE a1 = 1 WHERE 1, UPDATE c6 = 1 WHERE 1", forbidden("c6")],
		["ALTER STREAM k UPDATE b22 = 1, d = 1 WHERE 1", forbidden("d")],
	]);
});

test("a wrong sign stops FINAL and OPTIMIZE", async () => {
	const wrong = (step: string) =>
		`Code: 117. DB::Exception: Incorrect data: Sign = 48 (must be 1 or -1).: While executing CollapsingSortedTransform${step}. (INCORRECT_DATA)`;
	await follow([
		["CREATE STREAM c (a int, sign int8) ENGINE = CollapsingMergeTree(sign) ORDER BY a"],
		["INSERT INTO c (a, sign) VALUES (1, 48), (2, 1)"],
		["INSERT INTO c (a, sign) VALUES (3, 1)"],
		["SELECT a FROM c FINAL", wrong("")],
		["OPTIMIZE STREAM c FINAL", wrong(": CollapsingMergeTree")],
		["SELECT a FROM c ORDER BY a", "1\n2\n3"],
	]);
});

test("OPTIMIZE names the first key column that DEDUPLICATE BY leaves out, in the order of the table", async () => {
	const missing = (name: string, given: string) =>
		"Code: 8. DB::Exception: DEDUPLICATE BY expression must include all columns used in table's ORDER BY, PRIMARY KEY, or PARTITION BY " +
		`but '${name}' is missing. Expanded DEDUPLICATE BY columns expression: [${given}]. (THERE_IS_NO_COLUMN)`;
	await follow([
		["CREATE STREAM d (a int, b string, c float32, e int) ENGINE = MergeTree PARTITION BY length(b) ORDER BY (c, length(b), a)"],
		["OPTIMIZE STREAM d FINAL DEDUPLICATE BY e", missing("a", "'e'")],
		["OPTIMIZE STREAM d FINAL DEDUPLICATE BY e, a, c", missing("b", "'e', 'a', 'c'")],
	]);
});

test("OPTIMIZE lists the subcolumns of each column from the last to the first", async () => {
	await follow([
		["CREATE STREAM m (a int, c tuple(x tuple(y int, z int), w int), d array(nullable(string))) ENGINE = MergeTree ORDER BY a"],
		[
			"OPTIMIZE STREAM m FINAL DEDUPLICATE BY b",
			"Code: 16. DB::Exception: There is no column with name `b` in stream default.m (<uuid>). " +
				"There are columns: a, c, d, c.w, c.x.z, c.x.y, c.x, d.null, d.size0. (NO_SUCH_COLUMN_IN_STREAM)",
		],
	]);
});

test("INSERT finds what is wrong with the query before it looks at the number of columns", async () => {
	await follow([
		["CREATE STREAM m (a int, c string) ENGINE = Memory"],
		[
			"INSERT INTO m (a, c) SELECT to_YYYYMM(number) FROM numbers(5)",
			"Code: 43. DB::Exception: Illegal type uint64 of argument of function to_YYYYMM. " +
				"Should be Date, Date32, DateTime or DateTime64. (ILLEGAL_TYPE_OF_ARGUMENT)",
		],
	]);
});

test("ALTER finds what is wrong with each command before it looks at the table", async () => {
	await follow([
		["CREATE STREAM m (a int, b string) ENGINE = MergeTree ORDER BY a"],
		[
			"ALTER STREAM m UPDATE b = 'x', b = 'y' WHERE 1",
			"Code: 419. DB::Exception: Multiple assignments in the single statement to column `b`. (MULTIPLE_ASSIGNMENTS_TO_COLUMN)",
		],
		[
			"ALTER STREAM m RESET SETTING index_granularity, index_granularity",
			"Code: 36. DB::Exception: Duplicate setting name `index_granularity`. (BAD_ARGUMENTS)",
		],
		[
			"ALTER STREAM m DROP COLUMN x, ADD COLUMN c string ALIAS 'x' CODEC(LZ4)",
			"Code: 36. DB::Exception: Cannot specify codec for column type ALIAS. (BAD_ARGUMENTS)",
		],
		["ALTER STREAM m ADD COLUMN c nosuch, MATERIALIZE TTL", "Code: 50. DB::Exception: Unknown data type family: nosuch. (UNKNOWN_TYPE)"],
	]);
});

test("defaults see a plain constant for a column that is neither there nor wanted", async () => {
	await follow([
		["CREATE STREAM m (a int) ENGINE = MergeTree ORDER BY a"],
		["INSERT INTO m VALUES (1)"],
		["ALTER STREAM m ADD COLUMN d date"],
		["ALTER STREAM m ADD COLUMN s string DEFAULT to_string(d)"],
		["ALTER STREAM m ADD COLUMN i decimal(5, 3)"],
		["ALTER STREAM m ADD COLUMN t string DEFAULT to_type_name(i)"],
		["SELECT s, t FROM m", "0\tdecimal(9, 3)"],
		["SELECT d, s FROM m", "1970-01-01\t1970-01-01"],
		["SELECT * FROM m", "1\t1970-01-01\t1970-01-01\t0\tdecimal(5, 3)"],
		["CREATE STREAM s (a int, d date, m int DEFAULT to_YYYYMM(d))"],
		["INSERT INTO s (a, d) VALUES (1, '2020-01-01')"],
		[
			"INSERT INTO s (a) VALUES (1)",
			"Code: 43. DB::Exception: Illegal type uint8 of argument of function to_YYYYMM. " +
				"Should be Date, Date32, DateTime or DateTime64. (ILLEGAL_TYPE_OF_ARGUMENT)",
		],
		["INSERT INTO s (a) SELECT 1 SETTINGS enable_light_ingest = 0"],
		["DROP STREAM s"],
	]);
});

test("errors while reading name the part", async () => {
	const client = new TestClient();
	await client.run(
		"CREATE STREAM m (a int, s string, d int) ENGINE = MergeTree ORDER BY a",
		"INSERT INTO m VALUES (1, 'x', 2)",
		"ALTER STREAM m MODIFY COLUMN s int SETTINGS mutations_sync = 0",
	);
	assert.match(
		await client.run("SELECT a, d, s FROM m"),
		/: while executing 'FUNCTION _cast\(s :: \d, 'int32' :: 3\) -> _cast\(s, 'int32'\) int32 : \d': \(while reading from part \S*\/all_1_1_0\/\): While/,
	);
	assert.match(
		await client.run("SELECT latest_fail_reason FROM system.mutations"),
		/\(while reading from part \S*\/all_1_1_0\/\): While executing MergeTreeSequentialSource/,
	);
});

test("INSERT finds types that do not fit without rows", async () => {
	const illegal = "Code: 43. DB::Exception: Illegal type tuple(uint64, string) of argument of function to_int8";
	await follow([
		["CREATE STREAM d (a uint64, b array(int8) DEFAULT [(a, 'q')]) ENGINE = Memory"],
		["INSERT INTO d (a) VALUES (1)", `${illegal}. (ILLEGAL_TYPE_OF_ARGUMENT)`],
		[
			"INSERT INTO d (a, b) SELECT 1, [(number, 'q')] FROM numbers(0)",
			`${illegal}: while converting source column \`array_cast(tuple_cast(number, 'q'))\` to destination column b. (ILLEGAL_TYPE_OF_ARGUMENT)`,
		],
		[
			"INSERT INTO d (a, b) SELECT 'a', 1 FROM numbers(0)",
			"Code: 6. DB::Exception: Cannot parse string 'a' as uint64: parsing error at begin of string. Note: there are to_uint64_or_zero and to_uint64_or_null functions, which returns zero/null instead of throwing exception.: while converting source column `'a'` to destination column a. (CANNOT_PARSE_TEXT)",
		],
	]);
});

test("errors in expressions of VALUES", async () => {
	const start = "Code: 36. DB::Exception: Unknown element";
	const end = "While executing ValuesBlockInputFormat. (BAD_ARGUMENTS)";
	await follow([
		["CREATE STREAM e (a enum8('x' = 1), b int) ENGINE = Memory"],
		["INSERT INTO e (a) VALUES ((5)::enum8('x' = 1))", `${start} '(5)' for enum : ${end}`],
		["INSERT INTO e (a) VALUES (1::enum8('x' = 1)), (5::enum8('x' = 1))", `${start} '1' for enum , maybe you meant: ['x']: ${end}`],
		[
			"INSERT INTO e (b) VALUES (int_div(1, 0))",
			"Code: 153. DB::Exception: Division by zero: while executing 'FUNCTION int_div(_dummy_0 : 0, _dummy_1 : 1) -> int_div(_dummy_0, _dummy_1) nullable(uint64) : 4': While executing ValuesBlockInputFormat. (ILLEGAL_DIVISION)",
		],
	]);
});

test("keys of dictionaries that are bool, and types that attributes cannot have", async () => {
	const rest = "PRIMARY KEY k SOURCE(CLICKHOUSE(DB 'b' TABLE 't')) LAYOUT(HASHED()) LIFETIME(MIN 0 MAX 1000)";
	await follow([
		[`CREATE DICTIONARY d (k bool, v int32) ${rest}`],
		["DESCRIBE d", "k\tuint64\t\t\t\t\t\nv\tint32"],
		[
			`CREATE DICTIONARY e (k int32, v low_cardinality(nullable(string))) ${rest}`,
			"Code: 50. DB::Exception: Unknown type low_cardinality(nullable(string)) for dictionary attribute. (UNKNOWN_TYPE)",
		],
		["SELECT numeric_precision FROM system.columns WHERE database = 'system' AND type = 'bool' LIMIT 1", "8"],
	]);
});

test("defaults that need a nested column as a whole", async () => {
	const missing = (text: string, names: string) =>
		`Code: 47. DB::Exception: Missing columns: 'c' while processing query: '${text}', required columns: ${names} ${names}. (UNKNOWN_IDENTIFIER)`;
	await follow([
		[
			"CREATE STREAM t (a int, c array(tuple(x int8, y string)), d int DEFAULT length(c), e int DEFAULT 3, f int DEFAULT e + a) ENGINE = Memory",
		],
		[
			"INSERT INTO t (a) VALUES (1)",
			missing("_cast(length(c), 'int32') AS d, _cast(3, 'int32') AS e, _cast(e + a, 'int32') AS f", "'c' 'a'"),
		],
		["INSERT INTO t (a, d) VALUES (1, 2)"],
		["SELECT a, d, e, f FROM t", "1\t2\t3\t4"],
		["CREATE STREAM u (a int, c array(tuple(x int8, y string)), d int ALIAS length(c)) ENGINE = Memory"],
		["SELECT d FROM u", missing("length(c)", "'c'")],
		[
			"CREATE STREAM s (a int, c array(tuple(x int8, y string)), d int DEFAULT length(c))",
			"Code: 47. DB::Exception: Failed to create stream 'default.s', error=Failed to create stream: {ns=default name=s id=<uuid>}. (UNKNOWN_IDENTIFIER)",
		],
		[
			"CREATE STREAM n (a int, c array(tuple(x int8, y string)) ALIAS [(1, 'q')]) ENGINE = Null",
			"Code: 43. DB::Exception: Failed to create stream 'default.n', error=Failed to create stream: {ns=default name=n id=<uuid>}. (ILLEGAL_TYPE_OF_ARGUMENT)",
		],
		["CREATE STREAM s (a int)"],
		[
			"ALTER STREAM s ADD COLUMN c array(tuple(x int8, y string)) DEFAULT [(1, 'q')]",
			"Code: 43. DB::Exception: Failed to update s, error=error_code=43 error_message='Failed to update stream: stream={ns=default name=s id=<uuid>}'. (ILLEGAL_TYPE_OF_ARGUMENT)",
		],
		["SELECT name FROM system.columns WHERE table = 's' AND name NOT LIKE '\\_tp%'", "a"],
	]);
});

test("ALIAS and DEFAULT over parts of columns", async () => {
	await follow([
		[
			"CREATE STREAM t (a int, c tuple(x int, y int), j json, d int8 ALIAS c.x, e int ALIAS d + 1, f int ALIAS j.k::int) ENGINE = MergeTree ORDER BY a",
		],
		["INSERT INTO t (a, c, j) VALUES (1, (2, 3), '{\"k\": 5}')"],
		["SELECT d, e, f FROM t WHERE f = 5", "2\t3\t5"],
		["CREATE STREAM u (a int, c tuple(x int, y int), d int DEFAULT c.x) ENGINE = Memory"],
		[
			"INSERT INTO u (a, c) VALUES (1, (2, 3))",
			"Code: 10. DB::Exception: Not found column c.x:  in block a int32 int32(size = 0), " +
				"c tuple(x int32, y int32) tuple(size = 0, int32(size = 0), int32(size = 0)). (NOT_FOUND_COLUMN_IN_BLOCK)",
		],
	]);
});

test("errors of values that do not fit a column name the column", async () => {
	const parse = "Cannot parse string 'x' as int32: parsing error at begin of string. Note: there are to_int32_or_zero";
	const error = `Code: 6. DB::Exception: ${parse} and to_int32_or_null functions, which returns zero/null instead of throwing exception.`;
	const cast = (name: string) => `while executing 'FUNCTION _cast(${name} :: 0, int32 :: 1) -> _cast(${name}, int32) int32 : 2'`;
	await follow([
		["CREATE STREAM m (a string, b fixed_string(3)) ENGINE = Memory"],
		["INSERT INTO m VALUES ('x', 'y')"],
		["CREATE VIEW v (a int, b fixed_string(3)) AS SELECT a, b FROM m"],
		["SELECT a FROM v", `${error}: while converting source column a to destination column a: ${cast("a")}. (CANNOT_PARSE_TEXT)`],
		["CREATE STREAM k (a int) ENGINE = Null"],
		[
			"INSERT INTO k SELECT a AS `x y` FROM m",
			`${error}: while converting source column \`x y\` to destination column a: ${cast("x y")}. (CANNOT_PARSE_TEXT)`,
		],
		[
			"INSERT INTO k SELECT [a] FROM m LIMIT 0",
			"Code: 43. DB::Exception: Illegal type array(string) of argument of function to_int32: " +
				"while converting source column `array_cast(a)` to destination column a. (ILLEGAL_TYPE_OF_ARGUMENT)",
		],
		[
			"ALTER STREAM k MODIFY COLUMN a string CODEC(Delta, Default)",
			"Code: 36. DB::Exception: Codec Delta is not applicable for string because the data type is not of fixed size. (BAD_ARGUMENTS)",
		],
	]);
});
