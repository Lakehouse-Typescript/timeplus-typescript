import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, type TestContext, test } from "node:test";
import { MemoryFiles } from "../../src/storage/files.ts";
import { StreamClient } from "./client.ts";
import { counts, setHooks } from "./disk-hooks.ts";
import { startOnDisk, startThread } from "./on-disk.ts";

/** A disk that takes no new parts for a while, or only some of them. */
interface Disk {
	/** Paths with this pattern are refused from now on. Without one, all are taken. */
	refuse(pattern?: string): void;
	/** Number of files that the engine could not write itself. */
	readonly refused: number;
	readonly client: StreamClient;
	restart(change?: () => void): Promise<void>;
}

const everything = "/tmp_insert_";

/** All is in memory. */
async function inMemory(): Promise<Disk> {
	let refused = 0;
	let pattern: RegExp | undefined;
	const files = new Proxy(new MemoryFiles(), {
		get(target, name) {
			const value = Reflect.get(target, name, target);
			if (typeof value !== "function") return value;
			return (...values: unknown[]) => {
				const [path] = values;
				if (typeof path === "string" && path.includes(everything) && pattern?.test(path)) {
					refused++;
					throw new Error("ENOSPC: no space left on device");
				}
				return value.apply(target, values);
			};
		},
	});
	const client = await StreamClient.start(files);
	return {
		client,
		refuse(text) {
			pattern = text === undefined ? undefined : new RegExp(text);
		},
		get refused() {
			return refused;
		},
		restart: (change) => client.restart(change),
	};
}

/** All is on a real disk, and another thread writes new parts. It is refused the same files. */
async function withThread(t: TestContext): Promise<Disk> {
	const folder = mkdtempSync(join(tmpdir(), "timeplus-failing-"));
	process.env.DISK_HOOKS = join(folder, "hooks.json");
	setHooks({});
	Object.assign(counts, { refused: 0, parts: 0 });
	const client = await startOnDisk(folder);
	t.after(() => {
		assert.ok(counts.parts > 0, "no thread has written anything");
		rmSync(folder, { recursive: true, force: true });
	});
	return {
		client,
		refuse: (refuses) => setHooks({ ...(refuses && { refuses }) }),
		get refused() {
			return counts.refused;
		},
		async restart(change) {
			await client.restart(change);
			await startThread(client);
		},
	};
}

const ids = (client: StreamClient): Promise<string> => client.run("select array_sort(group_array(id)) from table(a)");

async function becomes(client: StreamClient, wanted: string): Promise<void> {
	const end = Date.now() + 15_000;
	while ((await ids(client)) !== wanted && Date.now() < end) await new Promise((resolve) => setTimeout(resolve, 50));
	assert.equal(await ids(client), wanted);
}

const saved = (client: StreamClient): string =>
	new TextDecoder().decode(client.files.read(`store/${client.stream("a").id.uuid}/0/committed_sn.txt`)).split("\n")[1]!;

for (const [where, open] of [
	["in memory", inMemory],
	["on a disk that another thread writes to", withThread],
] as const) {
	describe(where, () => {
		test("rows that cannot be written before a stop come from the log after the next start", async (t) => {
			const disk = await open(t);
			const { client } = disk;
			await client.fill("a", "create stream a (id int32)", "insert into a (id) values (1)");
			disk.refuse(everything);
			assert.equal(await client.run("insert into a (id) values (2), (3)"), "");
			await disk.restart(() => disk.refuse());
			assert.ok(disk.refused > 0);
			assert.equal(await ids(client), "[1,2,3]");
			await client.engine.stop();
		});

		test("rows are written as soon as the disk takes them again, and others do not wait for that", async (t) => {
			const disk = await open(t);
			const { client } = disk;
			await client.fill("a", "create stream a (id int32)", "insert into a (id) values (1)");
			disk.refuse(everything);
			await client.run("insert into a (id) values (2)");
			// It starts while the disk is still full.
			await disk.restart();
			await client.run("insert into a (id) values (3)");
			await client.stream("a").flush();
			assert.equal(await ids(client), "[1]");
			assert.equal(client.stream("a").shards[0]!.hasRowsLeft, true);
			disk.refuse();
			await client.fill("a", "insert into a (id) values (4)");
			assert.ok((await ids(client)).endsWith("4]"));
			await becomes(client, "[1,2,3,4]");
			assert.equal(client.stream("a").shards[0]!.hasRowsLeft, false);
			await disk.restart();
			assert.equal(await ids(client), "[1,2,3,4]");
			assert.equal(saved(client), "4");
			await client.engine.stop();
		});

		test("only the parts that are missing are written again", async (t) => {
			const disk = await open(t);
			const { client } = disk;
			await client.fill("a", "create stream a (id int32) partition by id % 3", "insert into a (id) values (1)");
			// Partitions 0 and 1 can be written, 2 cannot.
			disk.refuse(everything);
			await client.run("insert into a (id) values (3), (4), (5)", "insert into a (id) values (6), (7), (8)");
			await disk.restart(() => disk.refuse("/tmp_insert_(t\\d+_)?2_"));
			assert.ok(client.stream("a").shards[0]!.hasRowsLeft);
			assert.equal(saved(client), "1");
			disk.refuse();
			await becomes(client, "[1,3,4,5,6,7,8]");
			await disk.restart();
			assert.equal(await ids(client), "[1,3,4,5,6,7,8]");
			await client.engine.stop();
		});

		test("rows that are left do not come back after TRUNCATE", async (t) => {
			const disk = await open(t);
			const { client } = disk;
			await client.fill("a", "create stream a (id int32)", "insert into a (id) values (1)");
			disk.refuse(everything);
			await client.run("insert into a (id) values (2)");
			await disk.restart();
			assert.ok(client.stream("a").shards[0]!.hasRowsLeft);
			assert.equal(await client.run("truncate stream a"), "");
			disk.refuse();
			await client.fill("a", "insert into a (id) values (3)");
			assert.equal(client.stream("a").shards[0]!.hasRowsLeft, false);
			await disk.restart();
			assert.equal(await ids(client), "[3]");
			await client.engine.stop();
		});

		test("the newest row of a key stays, although older ones are written later", async (t) => {
			const disk = await open(t);
			const { client } = disk;
			const insert = (text: string): string => `insert into a (id, text) values (1, '${text}')`;
			await client.fill("a", "create stream a (id int32, text string) primary key id settings mode='versioned_kv'", insert("first"));
			disk.refuse(everything);
			await client.run(insert("older"));
			await disk.restart();
			disk.refuse();
			await client.fill("a", insert("newest"));
			const [shard] = client.stream("a").shards;
			assert.ok(shard!.hasRowsLeft);
			for (const end = Date.now() + 15_000; shard!.hasRowsLeft && Date.now() < end; )
				await new Promise((resolve) => setTimeout(resolve, 50));
			assert.equal(shard!.hasRowsLeft, false);
			assert.equal(await client.run("select id, text from table(a)"), "1\tnewest");
			assert.equal(await client.run("optimize stream a final", "select id, text from table(a)"), "1\tnewest");
			await client.engine.stop();
		});
	});
}
