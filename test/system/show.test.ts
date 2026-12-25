import assert from "node:assert/strict";
import { test } from "node:test";
import { registerStoredObjects } from "../../src/interpreter/stored-objects.ts";
import { TestClient } from "./support.ts";

test("SHOW CREATE … SETTINGS show_multi_versions gives the last definitions under the present name", async () => {
	const client = new TestClient();
	const versions = async (name: string): Promise<string[][]> => {
		const text = await client.run(`SHOW CREATE STREAM ${name} SETTINGS show_multi_versions = 1`);
		return text.split("\n").map((row) => {
			const [statement = "", version = "", , user = ""] = row.split("\t");
			return [/default\.\w+/.exec(statement)![0], version, user];
		});
	};
	await client.run("CREATE STREAM a (x int32) ENGINE = Null", "RENAME STREAM a TO b", "ALTER STREAM b ADD COLUMN y int32");
	assert.deepEqual(await versions("b"), [
		["default.b", "3", "proton"],
		["default.b", "2", "proton"],
	]);
	await client.run("CREATE STREAM m (x int32) ENGINE = Memory");
	assert.match(await client.run("SHOW CREATE m SETTINGS show_multi_versions = 1"), /^Code: 674\. .*NotFound: '\. \(RESOURCE_NOT_FOUND\)$/);
});

test("SHOW and SHOW CREATE of things that are no tables", async () => {
	const client = new TestClient();
	const versions = [1, 2].map((version) => ({ statement: `CREATE FUNCTION f ${version}`, version, modified: 0, modifiedBy: "me" }));
	registerStoredObjects("function", () => [
		{ name: "f", type: "Function", language: "JAVASCRIPT", history: { created: 0, createdBy: "me", versions } },
		{ name: "g", type: "Aggregate Function", language: "PYTHON", history: { created: 0, createdBy: "me", versions } },
	]);
	assert.equal(await client.run("SHOW FUNCTIONS WHERE language = 'PYTHON'"), "g\tAggregate Function\tPYTHON");
	assert.equal(await client.run("SHOW CREATE FUNCTION f"), "CREATE FUNCTION f 2");
	assert.equal(
		await client.run("SHOW CREATE FUNCTION f SETTINGS show_multi_versions = 1"),
		"CREATE FUNCTION f 2\t2\nCREATE FUNCTION f 1\t1",
	);
	assert.equal(await client.run("SHOW DISKS LIKE 'e%'"), "");
	assert.equal(await client.run("SHOW CREATE DISK x"), "Code: 479. DB::Exception: Disk 'x' doesn't exist. (UNKNOWN_DISK)");
	assert.equal(await client.run("SHOW TASKS FROM x"), "Code: 81. DB::Exception: Database x does not exist. (UNKNOWN_DATABASE)");
});
