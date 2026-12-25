import assert from "node:assert/strict";
import { test } from "node:test";
import type { MemoryFiles } from "../../src/storage/files.ts";
import { StreamClient } from "./client.ts";
import { CopiedFiles } from "./copied-files.ts";

const tables = {
	stream: "create stream t (a int32, b int64) settings shards = 2",
	"table with parts": "create stream t (a int32, b int64) engine = MergeTree order by a",
};

for (const [kind, create] of Object.entries(tables)) {
	/** Copies the files while a column gets another name. */
	const rename = async (isMoment: (path: string) => boolean): Promise<readonly MemoryFiles[]> => {
		const files = new CopiedFiles(isMoment);
		const client = await StreamClient.start(files);
		await client.run(create, "insert into t (a, b) values (1, 10), (2, 20)");
		if (kind === "stream") await client.stream("t").flush();
		files.copies.length = 0;
		await client.run("alter stream t rename column b to c");
		await client.engine.stop();
		return files.copies;
	};

	test(`a column of a ${kind} keeps its values if the engine ends when only the definition has the new name`, async () => {
		const copies = await rename((path) => /\/mutation_\d+\.txt$/.test(path));
		assert.equal(copies.length, kind === "stream" ? 2 : 1);
		for (const files of copies) {
			const client = await StreamClient.start(files);
			assert.equal(await client.run("select a, c from t order by a settings query_mode = 'table'"), "1\t10\n2\t20");
			await client.engine.stop();
		}
	});

	test(`a column of a ${kind} keeps its values if the engine ends before the definition has the new name`, async () => {
		const copies = await rename((path) => path.endsWith("/t.sql"));
		assert.ok(copies.length > 0);
		const client = await StreamClient.start(copies[0]);
		assert.equal(await client.run("select a, b from t order by a settings query_mode = 'table'"), "1\t10\n2\t20");
		assert.equal(await client.run("select count() from system.mutations"), "0");
		assert.equal(await client.run("alter stream t rename column b to c", "select sum(c) from t settings query_mode = 'table'"), "30");
		await client.engine.stop();
	});
}

test("nothing is left of a dictionary if the engine ends before its definition is saved", async () => {
	const files = new CopiedFiles((path) => path.endsWith("/d.sql"));
	const client = await StreamClient.start(files);
	const dictionary = "create dictionary d (a int32) primary key a source(null()) layout(flat()) lifetime(1)";
	assert.equal(await client.run(dictionary, "select name from system.dictionaries"), "d");
	await client.engine.stop();
	const next = await StreamClient.start(files.copies[0]);
	assert.equal(await next.run("select name from system.dictionaries"), "");
	assert.equal(await next.run(dictionary, "select name from system.dictionaries"), "d");
	await next.engine.stop();
});
