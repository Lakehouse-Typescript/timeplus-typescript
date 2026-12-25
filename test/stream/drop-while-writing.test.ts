import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import type { StreamClient } from "./client.ts";
import { counts, moments, setHooks, whenHeld } from "./disk-hooks.ts";
import { startOnDisk } from "./on-disk.ts";

const sleep = (milliseconds: number): Promise<void> => new Promise((wake) => setTimeout(wake, milliseconds));
const ids = (client: StreamClient): Promise<string> => client.run("select array_sort(group_array(id)) from table(a)");
const create = "create stream a (id int32) partition by id % 2";

/** Statements that come while a thread writes the rows 3 and 4, and the rows that are there after the row 9 has come too. */
const cases: readonly (readonly [statement: string, rows: string])[] = [
	["drop stream a", "[9]"],
	["truncate stream a", "[9]"],
	["alter stream a add column b int32 default id + 1", "[1,2,3,4,9]"],
	["", "[1,2,3,4,9]"],
];

describe("while a thread writes new rows", () => {
	for (const [statement, rows] of cases) {
		for (const moment of moments.slice(0, 3)) {
			test(`${statement || "the engine ends"}, ${moment}`, async (t) => {
				const folder = mkdtempSync(join(tmpdir(), "timeplus-drop-"));
				t.after(() => rmSync(folder, { recursive: true, force: true }));
				process.env.DISK_HOOKS = join(folder, "hooks.json");
				setHooks({});
				const messages: string[] = [];
				const client = await startOnDisk(folder, (level, source, message) => {
					if (level === "error" || level === "warning") messages.push(`${source}: ${message}`);
				});
				const { files } = client;
				await client.fill("a", create, "insert into a (id) values (1), (2)");
				const path = client.stream("a").shards[0]!.storage!.store.folder;

				setHooks({ holdsAt: moment });
				await client.run("insert into a (id) values (3), (4)");
				const flushed = client.stream("a").flush();
				await whenHeld();
				const work = statement ? client.run(statement) : client.restart();
				await sleep(50);
				setHooks({});
				assert.equal((await work) ?? "", "");
				await flushed;

				if (statement.startsWith("drop")) {
					for (const end = Date.now() + 10_000; files.exists(path) && Date.now() < end; ) await sleep(5);
					assert.equal(files.exists(path), false);
					await client.run(create);
				}
				await client.fill("a", "insert into a (id) values (9)");
				assert.equal(await ids(client), rows);
				const { folder: parts } = client.stream("a").shards[0]!.storage!.store;
				assert.deepEqual(
					files.list(parts).filter((name) => name.startsWith("tmp")),
					[],
				);
				assert.deepEqual(messages, []);
				await client.engine.stop();
			});
		}
	}

	test("columns that changed meanwhile", async (t) => {
		const folder = mkdtempSync(join(tmpdir(), "timeplus-alter-"));
		t.after(() => rmSync(folder, { recursive: true, force: true }));
		process.env.DISK_HOOKS = join(folder, "hooks.json");
		setHooks({});
		const before = counts.parts;
		const client = await startOnDisk(folder);
		await client.run("create stream a (id int32, t string, u string)");
		await client.run("insert into a (id, t) values (1, 'x')", "alter stream a rename column t to v");
		await client.run("alter stream a add column w string default concat(v, to_string(id))", "alter stream a drop column u");
		await client.fill("a", "insert into a (id, v) values (2, 'y')");
		assert.equal(await client.run("select id, v, w from table(a) order by id"), "1\tx\tx1\n2\ty\ty2");
		assert.ok(counts.parts >= before + 2);
		await client.engine.stop();
	});
});
