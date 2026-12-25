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

	test("an Ordinary database keeps what is left of detached tables unless they may go too", async () => {
		const files = new MemoryFiles();
		const client = new TestClient({ files });
		const refused = await client.run("CREATE DATABASE o ENGINE = Ordinary SETTINGS allow_deprecated_database_ordinary = 1");
		assert.match(refused, /Ordinary database engine is deprecated/);
		assert.equal(await client.run("ATTACH DATABASE o ENGINE = Ordinary", "CREATE STREAM o.t (n int32) ENGINE = MergeTree ORDER BY n"), "");
		assert.equal(await client.run("DETACH STREAM o.t PERMANENTLY"), "");
		assert.match(
			await client.run("DROP DATABASE o"),
			/^Code: 219.*Directory not empty \["data\/o\/"\].*force_remove_data_recursively_on_drop setting/,
		);
		assert.match(await client.run("DROP DATABASE o"), /UNKNOWN_DATABASE/);
		assert.equal(await client.run("ATTACH DATABASE o", "DROP DATABASE o SETTINGS force_remove_data_recursively_on_drop = 1"), "");
		assert.deepEqual([...files.list("data"), ...files.list("metadata")], ["default.sql", "system.sql"]);
		await client.engine.stop();
	});

	test("engines that have to be allowed", async () => {
		const create = "CREATE DATABASE d ENGINE = Replicated('a', 'b', 'c')";
		const message = "Replicated is an experimental database engine. Enable allow_experimental_database_replicated to use it.";
		assert.match(await new TestClient().run(create), new RegExp(message));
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
