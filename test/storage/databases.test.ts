import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { MemoryFiles, Timeplus } from "../../src/node.ts";

describe("databases", () => {
	test("a detached database keeps its tables and their rows, also over a restart", async () => {
		const files = new MemoryFiles();
		const first = await Timeplus.open({ files });
		await first.exec(`
			CREATE DATABASE shop;
			CREATE STREAM shop.items (id int32) ENGINE = MergeTree ORDER BY id;
			CREATE VIEW shop.ids AS SELECT id FROM shop.items;
			INSERT INTO shop.items (id) VALUES (7);
			DETACH DATABASE shop;
		`);
		await assert.rejects(first.query("SELECT id FROM shop.ids"), /Database shop doesn't exist/);
		await assert.rejects(first.exec("CREATE DATABASE shop"), { codeName: "ATOMIC_RENAME_FAIL" });
		await first.exec("ATTACH DATABASE shop");
		assert.deepEqual((await first.query("SELECT id FROM shop.ids")).rows, [{ id: 7 }]);
		await first.exec("DETACH DATABASE shop");
		await first.close();

		const second = await Timeplus.open({ files });
		assert.deepEqual((await second.query("SELECT id FROM shop.ids")).rows, [{ id: 7 }]);
		await second.exec("DROP DATABASE shop CASCADE");
		await assert.rejects(second.exec("ATTACH DATABASE shop"), { codeName: "UNKNOWN_DATABASE_ENGINE" });
		await second.close();
	});

	test("a database in memory is there again without its tables", async () => {
		const files = new MemoryFiles();
		const first = await Timeplus.open({ files });
		await first.exec("CREATE DATABASE scratch ENGINE = Memory; CREATE STREAM scratch.t (x int32) ENGINE = Memory");
		await first.close();
		const second = await Timeplus.open({ files });
		assert.deepEqual((await second.query("SHOW STREAMS FROM scratch")).rows, []);
		assert.deepEqual((await second.query("SELECT name FROM system.databases WHERE name ILIKE 'scratch'")).rows, [{ name: "scratch" }]);
		await second.close();
	});
});
