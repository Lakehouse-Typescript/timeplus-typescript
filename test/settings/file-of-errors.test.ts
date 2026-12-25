import assert from "node:assert/strict";
import { test } from "node:test";
import { TestClient } from "../system/support.ts";

test("rows that cannot be read are kept in a file of the user", async () => {
	const client = new TestClient();
	const { files, root, folder } = client.engine.userFiles;
	const textOf = (name: string): string | undefined => {
		const path = `${folder}/${name}`.slice(root.length + 1);
		const time = /(?<=^"|^\{"time":")20\d\d-\d\d-\d\d \d\d:\d\d:\d\d(?=")/gm;
		return files.exists(path) ? new TextDecoder().decode(files.read(path)).replace(time, "now") : undefined;
	};
	const insert = async (path: string, format: string, data: string): Promise<string> => {
		await client.run(`SET input_format_record_errors_file_path = '${path}'`);
		return client.run(`INSERT INTO errors FORMAT ${format} ${data}`);
	};
	await client.run("CREATE STREAM errors (a int32, b datetime('UTC')) ENGINE = Memory", "SET input_format_allow_errors_num = 10");

	const csv = "1,2020-01-01 00:00:00\nx,2020-01-01 00:00:00\n3,abc\n4,2020-01-01 00:00:00\n";
	assert.equal(await insert("one", "CSV", csv), "");
	const second = `"now","default","errors",2,"Row 2:
Column 0,   name: a, type: int32,           ERROR: text ""x,2020-01-"" is not like int32","x,2020-01-01 00:00:00"
`;
	const third = `"now","default","errors",3,"Row 3:
Column 0,   name: a, type: int32,           parsed text: ""3""
Column 1,   name: b, type: datetime('UTC'), ERROR: text ""abc<LINE FEED>4,2020"" is not like datetime('UTC')","3,abc"
`;
	assert.equal(textOf("one"), second + third);
	// A file that is there already stays as it is.
	assert.equal(await insert("one", "CSV", csv.slice(0, csv.indexOf("3"))), "");
	assert.deepEqual([textOf("one"), textOf("one_new")], [second + third, second]);

	assert.equal(await insert("two", "JSONEachRow", '{"a":1}\n{"a":"x"}\n{"a":[1]}\n'), "");
	assert.equal(textOf("two"), '"now","default","errors",2,"",""\n"now","default","errors",3,"",""\n');

	await client.run("SET errors_output_format = 'JSONEachRow'");
	assert.equal(await insert("three", "TSV", "1\t2020-01-01 00:00:00\nx\t2020-01-01 00:00:00\n"), "");
	const reason = 'Row 2:\\nColumn 0,   name: a, type: int32,           ERROR: text \\"x<TAB>2020-01-\\" is not like int32';
	const row = `{"time":"now","database":"default","table":"errors","offset":2,"reason":"${reason}","raw_data":"x\\t2020-01-01 00:00:00"}`;
	assert.equal(textOf("three"), `${row}\n`);
	assert.equal(await insert("four", "TSV", "1\t2020-01-01 00:00:00\n"), "");
	assert.equal(textOf("four"), "");

	assert.match(
		await insert("none/five", "CSV", csv),
		/^Code: 107. DB::ErrnoException: Cannot open file .*none\/five, errno: 2, strerror: /,
	);
	assert.match(await insert("../../five", "CSV", csv), /^Code: 291/);
	assert.equal(await client.run("SELECT a, count() FROM errors GROUP BY a ORDER BY a"), "1\t5\n4\t1");
});
