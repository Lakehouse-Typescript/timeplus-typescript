import assert from "node:assert/strict";
import { test } from "node:test";
import { TestClient } from "./support.ts";

test("functions of dictionaries are found in upper case too", async () => {
	const client = new TestClient();
	await client.run("create dictionary d (id uint64, v string default 'none') primary key id source(null()) layout(flat()) lifetime(0)");
	const rows = await client.run(
		"select DICT_GET('d', 'v', to_uint64(1)), Dict_Has('d', to_uint64(1)), DICT_GET_STRING_OR_DEFAULT('d', 'v', to_uint64(2), 'x')",
	);
	assert.equal(rows, "none\t0\tx");
	const others = "select count() from system.functions where name like 'dict_%' and case_insensitive = 0";
	assert.equal(await client.run(others), "0");
});
