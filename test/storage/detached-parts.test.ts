import assert from "node:assert/strict";
import { test } from "node:test";
import { TestClient } from "../system/support.ts";

test("parts without a list of columns are refused", async () => {
	const client = new TestClient();
	const attach = async (name: string, settings: string): Promise<string> => {
		await client.run(
			`CREATE STREAM ${name} (a int, s string) ENGINE = MergeTree ORDER BY a ${settings}`,
			`INSERT INTO ${name} (a, s) VALUES (1, 'x')`,
			`ALTER STREAM ${name} DETACH PART 'all_1_1_0'`,
		);
		const folder = await client.run(`SELECT data_paths[1] FROM system.tables WHERE name = '${name}'`);
		client.engine.files.remove(`${folder}detached/all_1_1_0/columns.txt`);
		return client.run(`ALTER STREAM ${name} ATTACH PART 'all_1_1_0'`);
	};
	assert.match(await attach("compact", ""), /^Code: 226\. .* No columns\.txt in part all_1_1_0, expected path store\/.*\/columns\.txt/);
	const wide = await attach("wide", "SETTINGS min_bytes_for_wide_part = 0, min_rows_for_wide_part = 0");
	assert.equal(wide, "Code: 16. DB::Exception: There is no column or subcolumn a in part all_1_1_0. (NO_SUCH_COLUMN_IN_STREAM)");
	assert.equal(await client.run("SELECT name FROM system.detached_parts WHERE table = 'wide'"), "all_1_1_0");
});
