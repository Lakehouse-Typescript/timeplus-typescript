import assert from "node:assert/strict";
import { test } from "node:test";
import { TestClient } from "./support.ts";

// All expected values come from Proton 3.0.33.

test("the function view", async () => {
	const client = new TestClient();
	assert.equal(await client.run("SELECT * FROM view(SELECT * FROM numbers(3))"), "0\n1\n2");
	assert.equal(await client.run("SELECT * FROM view(SELECT 1 UNION ALL SELECT 2) ORDER BY 1"), "1\n2");
	const noQuery = "Code: 36. DB::Exception: Function 'view' requires a query argument. (BAD_ARGUMENTS)";
	assert.equal(await client.run("SELECT * FROM view((SELECT 1))"), noQuery);
	assert.equal(await client.run("SELECT * FROM view(1)"), noQuery);
	const query = "SELECT number FROM view(SELECT number FROM numbers(9)) AS v WHERE number > 5";
	assert.equal(await client.run(query), "6\n7\n8");
	const syntax = "SELECT number FROM view( SELECT number FROM numbers(9) ) AS v WHERE number > 5";
	assert.equal((await client.run(`EXPLAIN SYNTAX ${query} FORMAT TSVRaw`)).replace(/\s+/g, " "), syntax);
});

test("views with parameters and names that nothing has", async () => {
	const client = new TestClient();
	await client.run("CREATE VIEW pv AS SELECT number AS price FROM numbers(50) WHERE number = {price:uint64}");
	assert.equal(await client.run("SELECT price FROM pv(price = 20)"), "20");
	assert.equal(await client.run("SELECT price FROM default.pv(price = 20)"), "20");
	assert.equal(await client.run("SELECT price FROM `default`.`pv`(price = 20)"), "20");
	const unknown = (name: string): string => `Code: 46. DB::Exception: Unknown function ${name}`;
	const suffix = ":  or incorrect parameterized view. (UNKNOWN_FUNCTION)";
	assert.equal(await client.run("SELECT price FROM `default.pv`(price = 20)"), unknown("default.pv") + suffix);
	assert.equal(await client.run("SELECT * FROM nofunc(3)"), unknown("nofunc") + suffix);
	assert.equal(await client.run("INSERT INTO FUNCTION nofunc(3) SELECT 1"), `${unknown("nofunc")}. (UNKNOWN_FUNCTION)`);
	assert.equal(await client.run("DESCRIBE pv(price = 20)"), `${unknown("pv")}. (UNKNOWN_FUNCTION)`);
});

test("names that were nearly right", async () => {
	const client = new TestClient();
	assert.match(await client.run("SELECT arrayJoin([1])"), /Unknown function arrayJoin\. Maybe you meant: \['array_join',/);
});
