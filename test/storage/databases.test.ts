import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { MemoryFiles, Timeplus } from "../../src/node.ts";
import { TestClient } from "../system/support.ts";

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

	test("the files of a folder are the tables of a database", async () => {
		const files = new MemoryFiles();
		const write = (name: string, text: string): void => files.write(`user_files/sales/${name}`, new TextEncoder().encode(text));
		write("may.csv", "id,name\n1,tea\n2,milk\n");
		write("june.csv", "id,name\n3,rice\n");
		const first = new TestClient({ files });
		assert.match(await first.run("CREATE DATABASE f ENGINE = Filesystem('/etc')"), /Path must be inside user-files path: \/user_files/);
		assert.match(await first.run("CREATE DATABASE f ENGINE = Filesystem('none')"), /Path does not exist: \/user_files\/none/);
		assert.equal(await first.run("CREATE DATABASE f ENGINE = Filesystem('sales')", "SHOW STREAMS FROM f"), "");
		assert.equal(await first.run("SELECT name FROM f.`may.csv` WHERE id = 2"), "milk");
		await first.engine.stop();

		const second = new TestClient({ files });
		await second.engine.start();
		assert.equal(await second.run("SELECT count(), max(name) FROM f.`*.csv`"), "3\ttea");
		assert.match(await second.run("SELECT * FROM f.`july.csv`"), /UNKNOWN_STREAM/);
		assert.match(await second.run("SELECT * FROM f.`../../secret.csv`"), /PATH_ACCESS_DENIED/);
		assert.match(await second.run("SHOW CREATE f.`may.csv`"), /There is no SHOW CREATE STREAM query for DatabaseFilesystem/);
		assert.match(await second.run("DROP STREAM f.`may.csv`"), /There is no DROP TABLE query for DatabaseFilesystem/);
		await second.engine.stop();
	});
});
