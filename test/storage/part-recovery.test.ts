import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Timeplus } from "../../src/node.ts";

test("a broken active part cannot silently disappear on restart", async (t) => {
	const path = await mkdtemp(join(tmpdir(), "parts-"));
	t.after(() => rm(path, { recursive: true, force: true }));
	const db = await Timeplus.open({ path });
	try {
		await db.exec("CREATE STREAM s (id int32, v int32)");
		await db.exec("CREATE STREAM good (id int32)");
		for (const i of [1, 2, 3]) await db.exec(`INSERT INTO s (id,v) VALUES (${i},${i})`);
	} finally {
		await db.close();
	}
	const files = (await readdir(path, { recursive: true }))
		.filter((file) => file.endsWith("data.bin") && file.split(/[\\/]/).includes("0"))
		.sort();
	assert.equal(files.length, 3);
	const part = join(path, files[1]!);
	const bytes = await readFile(part);
	for (const damage of [bytes.subarray(0, 0), bytes.subarray(0, bytes.length >> 1), Buffer.alloc(bytes.length)]) {
		await writeFile(part, damage);
		const reopened = await Timeplus.open({ path });
		try {
			await assert.rejects(reopened.query("SELECT count() FROM table(s)"), /Cannot recover part/);
			await assert.rejects(reopened.query("SELECT sum(v) FROM table(s)"), /Cannot recover part/);
			await reopened.query("SELECT count() FROM table(good)");
			assert.deepEqual(await readFile(part), damage);
		} finally {
			await reopened.close();
		}
	}
});
