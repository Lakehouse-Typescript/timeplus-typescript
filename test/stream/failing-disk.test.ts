import assert from "node:assert/strict";
import { test } from "node:test";
import { type Files, MemoryFiles } from "../../src/storage/files.ts";
import { StreamClient } from "./client.ts";

/** Files on a disk that takes no new parts for a while, or only some of them. */
function brokenFiles(): { files: Files; disk: { refuses: (path: string) => boolean; refused: number } } {
	const disk = { refuses: (_path: string): boolean => false, refused: 0 };
	const files = new Proxy(new MemoryFiles(), {
		get(target, name) {
			const value = Reflect.get(target, name, target);
			if (typeof value !== "function") return value;
			return (...values: unknown[]) => {
				const [path] = values;
				if (typeof path === "string" && path.includes("tmp_insert_") && disk.refuses(path)) {
					disk.refused++;
					throw new Error("ENOSPC: no space left on device");
				}
				return value.apply(target, values);
			};
		},
	});
	return { files, disk };
}

const nothing = (): boolean => false;
const everything = (): boolean => true;

const ids = (client: StreamClient): Promise<string> => client.run("select array_sort(group_array(id)) from table(a)");

async function becomes(client: StreamClient, wanted: string): Promise<void> {
	const end = Date.now() + 15_000;
	while ((await ids(client)) !== wanted && Date.now() < end) await new Promise((resolve) => setTimeout(resolve, 50));
	assert.equal(await ids(client), wanted);
}

const saved = (client: StreamClient): string =>
	new TextDecoder().decode(client.files.read(`store/${client.stream("a").id.uuid}/0/committed_sn.txt`)).split("\n")[1]!;

test("rows that cannot be written before a stop come from the log after the next start", async () => {
	const { files, disk } = brokenFiles();
	const client = await StreamClient.start(files);
	await client.fill("a", "create stream a (id int32)", "insert into a (id) values (1)");
	disk.refuses = everything;
	assert.equal(await client.run("insert into a (id) values (2), (3)"), "");
	await client.restart(() => {
		disk.refuses = nothing;
	});
	assert.ok(disk.refused > 0);
	assert.equal(await ids(client), "[1,2,3]");
	await client.engine.stop();
});

test("rows are written as soon as the disk takes them again, and others do not wait for that", async () => {
	const { files, disk } = brokenFiles();
	const client = await StreamClient.start(files);
	await client.fill("a", "create stream a (id int32)", "insert into a (id) values (1)");
	disk.refuses = everything;
	await client.run("insert into a (id) values (2)");
	// It starts while the disk is still full.
	await client.restart();
	await client.run("insert into a (id) values (3)");
	await client.stream("a").flush();
	assert.equal(await ids(client), "[1]");
	assert.equal(client.stream("a").shards[0]!.hasRowsLeft, true);
	disk.refuses = nothing;
	await client.fill("a", "insert into a (id) values (4)");
	assert.equal(await ids(client), "[1,4]");
	await becomes(client, "[1,2,3,4]");
	assert.equal(client.stream("a").shards[0]!.hasRowsLeft, false);
	await client.restart();
	assert.equal(await ids(client), "[1,2,3,4]");
	assert.equal(saved(client), "4");
	await client.engine.stop();
});

test("only the parts that are missing are written again", async () => {
	const { files, disk } = brokenFiles();
	const client = await StreamClient.start(files);
	await client.fill("a", "create stream a (id int32) partition by id % 3", "insert into a (id) values (1)");
	// Partitions 0 and 1 can be written, 2 cannot.
	disk.refuses = everything;
	await client.run("insert into a (id) values (3), (4), (5)", "insert into a (id) values (6), (7), (8)");
	await client.restart(() => {
		disk.refuses = (path) => path.includes("tmp_insert_2_");
	});
	assert.ok(client.stream("a").shards[0]!.hasRowsLeft);
	assert.equal(saved(client), "1");
	disk.refuses = nothing;
	await becomes(client, "[1,3,4,5,6,7,8]");
	await client.restart();
	assert.equal(await ids(client), "[1,3,4,5,6,7,8]");
	await client.engine.stop();
});

test("rows that are left do not come back after TRUNCATE", async () => {
	const { files, disk } = brokenFiles();
	const client = await StreamClient.start(files);
	await client.fill("a", "create stream a (id int32)", "insert into a (id) values (1)");
	disk.refuses = everything;
	await client.run("insert into a (id) values (2)");
	await client.restart();
	assert.ok(client.stream("a").shards[0]!.hasRowsLeft);
	assert.equal(await client.run("truncate stream a"), "");
	disk.refuses = nothing;
	await client.fill("a", "insert into a (id) values (3)");
	assert.equal(client.stream("a").shards[0]!.hasRowsLeft, false);
	await client.restart();
	assert.equal(await ids(client), "[3]");
	await client.engine.stop();
});

test("the newest row of a key stays, although older ones are written later", async () => {
	const { files, disk } = brokenFiles();
	const client = await StreamClient.start(files);
	const insert = (text: string): string => `insert into a (id, text) values (1, '${text}')`;
	await client.fill("a", "create stream a (id int32, text string) primary key id settings mode='versioned_kv'", insert("first"));
	disk.refuses = everything;
	await client.run(insert("older"));
	await client.restart();
	disk.refuses = nothing;
	await client.fill("a", insert("newest"));
	const [shard] = client.stream("a").shards;
	assert.ok(shard!.hasRowsLeft);
	for (const end = Date.now() + 15_000; shard!.hasRowsLeft && Date.now() < end; ) await new Promise((resolve) => setTimeout(resolve, 50));
	assert.equal(shard!.hasRowsLeft, false);
	assert.equal(await client.run("select id, text from table(a)"), "1\tnewest");
	assert.equal(await client.run("optimize stream a final", "select id, text from table(a)"), "1\tnewest");
	await client.engine.stop();
});
