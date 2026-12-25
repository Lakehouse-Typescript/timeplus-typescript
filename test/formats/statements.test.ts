import assert from "node:assert/strict";
import { test } from "node:test";
import { TestClient } from "../system/support.ts";

// All answers are those of a real Proton.

test("schemas of formats can be made, shown and dropped", async () => {
	const client = new TestClient();
	const body = 'syntax = "proto3"; message M { string s = 1; int32 n = 2; }';
	const create = `create format schema p as '${body}' type Protobuf`;
	assert.equal(await client.run(create), "");
	const error = async (sql: string): Promise<string> => (await client.run(sql)).replace(/^Code: (\d+)\. DB::Exception: /, "$1 ");
	assert.equal(await error(create), "2610 Protobuf format schema p already exists. (FORMAT_SCHEMA_ALREADY_EXISTS)");
	assert.equal(await client.run(create.replace("schema", "schema if not exists")), "");
	assert.equal(
		await error(`create format schema q as 'syntax = "proto3"; message M { strin }' type Protobuf`),
		"2614 Failed to create format schema q: error_code=434 error_message=Cannot parse schema, found an error at line 0, column 37, error: Expected field name.: Protobuf schema q was invalid. (CANNOT_CREATE_FORMAT_SCHEMA)",
	);
	assert.equal(
		await error("create format schema q as 'x' type CapnProto"),
		"2614 Failed to create format schema q: error_code=73 error_message=Unknown format CapnProto. (CANNOT_CREATE_FORMAT_SCHEMA)",
	);
	await client.run(`create format schema a as '{"type":"record","name":"R","fields":[{"name":"s","type":"string"}]}' type Avro`);
	assert.equal(await client.run("show format schemas"), "a\tAvro\np\tProtobuf");
	assert.equal(await client.run("show create format schema p"), `CREATE FORMAT SCHEMA p AS\\n$$\\n${body}\\n$$\\nTYPE Protobuf`);
	assert.equal(await client.run("drop format schema p", "drop format schema a", "show format schemas"), "");
	assert.equal(
		await error("drop format schema p"),
		"2615 Failed to delete format schema p format : error_code=2611 error_message=Format schema p doesn't exists. (CANNOT_DELETE_FORMAT_SCHEMA)",
	);
	assert.equal(await client.run("drop format schema if exists p"), "");
});

test("texts for null may go over the end of a read buffer", async () => {
	const client = new TestClient();
	await client.run("insert into function file('a.txt', 'RawBLOB') select 'null\\t4\\nnull\\t10\\n42\\tnan\\n'");
	const end = (size: number): string => `settings input_format_parallel_parsing = 0, max_read_buffer_size = ${size}`;
	for (const size of [1, 2, 3, 4, 100]) {
		const rows = await client.run(
			`select x is null, y from file('a.txt', 'TSV', 'x nullable(float64), y nullable(string)') ${end(size)}, format_tsv_null_representation = 'null'`,
		);
		assert.equal(rows, "true\t4\ntrue\t10\nfalse\tnan");
	}
	const quoted = async (size: number): Promise<string> =>
		client.run(
			`select * from file('a.txt', 'CustomSeparated', 'x nullable(float64), y nullable(uint64)') ${end(size)}, format_custom_escaping_rule = 'Quoted'`,
		);
	const noRows = "Could not print diagnostic info because two last rows aren't in buffer (rare case)\n: While executing";
	assert.equal(
		await quoted(1),
		`Code: 33. DB::Exception: Error while parsing Nullable: got an unquoted string n instead of a number: (in file/uri /user_files/a.txt): (at row 3)\n: ${noRows} CustomSeparatedRowInputFormat: While executing File. (CANNOT_READ_ALL_DATA)`,
	);
	for (const [size, left] of Object.entries({ 2: "na", 3: "nan", 4: "na", 6: "nan\\n" })) {
		assert.equal(
			await quoted(Number(size)),
			`Code: 27. DB::ParsingException: Cannot parse input: expected '\\n' before: '${left}': ${noRows} CustomSeparatedRowInputFormat: While executing File: (in file/uri /user_files/a.txt): (at row 3)\n. (CANNOT_PARSE_INPUT_ASSERTION_FAILED)`,
		);
	}
});

test("documents of columns may have no rows", async () => {
	const client = new TestClient();
	await client.run(`insert into function file('b.txt', 'RawBLOB') select '[[1, 2], [3, 4]] [] [[], []] [[5]] [[6], ["s"]]'`);
	assert.equal(await client.run("select * from file('b.txt', 'JSONCompactColumns')"), "1\t3\n2\t4\n5\t\\N\n6\ts");
	assert.equal(await client.run("select * from file('b.txt', 'JSONCompactColumns', 'a uint32, t string')"), "1\t3\n2\t4\n5\t\n6\ts");
	assert.equal(
		await client.run("select * from file('b.txt', 'JSONCompactColumns', 'a uint32, t uint32')"),
		`Code: 27. DB::ParsingException: Cannot parse input: expected '"' before: 's"]]': (while reading the value of key t): While executing JSONColumnsBlockInputFormatBase: While executing File. (CANNOT_PARSE_INPUT_ASSERTION_FAILED)`,
	);
});
