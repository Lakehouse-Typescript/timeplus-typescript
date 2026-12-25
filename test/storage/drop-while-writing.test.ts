import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { LocalEngine } from "../../src/engine.ts";
import type { PartStore } from "../../src/storage/mergetree/part-store.ts";
import { MergeThreads } from "../../src/storage/threads/merge-threads.ts";
import { openOnDisk, run, storeOf } from "../mergetree/engine.ts";

const create = "CREATE STREAM t (a int64) ENGINE = MergeTree ORDER BY a SETTINGS max_bytes_to_merge_at_max_space_in_pool = 1";

async function fill(engine: LocalEngine, rows: number): Promise<PartStore> {
	await run(engine, create);
	for (let block = 0; block < 3; block++) await run(engine, `INSERT INTO t SELECT number + ${block} FROM numbers(${rows})`);
	return storeOf(engine, "t");
}

async function until(test: () => boolean): Promise<void> {
	const start = performance.now();
	while (!test()) {
		assert.ok(performance.now() - start < 60_000, "It takes too long");
		await new Promise((wake) => setTimeout(wake, 5));
	}
}

const isThere = ({ files, folder }: PartStore): boolean => files.exists(folder);

describe("A table goes while others write to it", () => {
	for (const statement of ["DROP STREAM t", "TRUNCATE STREAM t", "DETACH STREAM t"]) {
		test(`${statement} ends a merge in a thread`, async (t) => {
			const messages: string[] = [];
			const engine = await openOnDisk(t, {
				merges: new MergeThreads({ startSize: 0, leastSize: 0, most: 1 }),
				// A thread that does not stop within 5 seconds, on a busy machine, is ended with an error in the log.
				log: (level, source, message) => {
					if (level === "error" && source !== "MergeThreads") messages.push(`${source}: ${message}`);
				},
			});
			const store = await fill(engine, 100_000);
			const merge = run(engine, "OPTIMIZE STREAM t FINAL").catch(() => {});
			await until(() => store.parts.isRead);
			await run(engine, statement);
			await merge;
			if (statement.startsWith("DROP")) await until(() => !isThere(store));
			else
				assert.deepEqual(
					store.files.list(store.folder).filter((name) => name.startsWith("tmp")),
					[],
				);
			if (statement.startsWith("DETACH")) await run(engine, "ATTACH STREAM t");
			else if (statement.startsWith("DROP")) await fill(engine, 1);
			const rows = { DROP: 3n, TRUNCATE: 0n, DETACH: 300_000n }[statement.split(" ")[0]!];
			assert.deepEqual(await run(engine, "SELECT count() FROM t"), [[rows]]);
			assert.deepEqual(messages, []);
		});
	}

	test("rows for a dropped table go with it", async (t) => {
		const engine = await openOnDisk(t);
		const store = await fill(engine, 1);
		const insert = run(engine, "INSERT INTO t SELECT number + sleep_each_row(0.01) FROM numbers(30) SETTINGS max_block_size = 5");
		await until(() => !engine.catalog.get({ database: "default", name: "t" }).users.isFree());
		await run(engine, "DROP STREAM t", create, "INSERT INTO t VALUES (7)");
		assert.ok(isThere(store));
		await insert;
		await until(() => !isThere(store));
		assert.deepEqual(await run(engine, "SELECT count(), sum(a) FROM t"), [[1n, 7n]]);
	});

	test("files stay for a thread whose query is over", async (t) => {
		const engine = await openOnDisk(t);
		const store = await fill(engine, 1);
		const [part] = store.parts.active;
		part!.readers++;
		await run(engine, "TRUNCATE STREAM t");
		store.clearOldParts(true);
		assert.ok(part!.files.exists(part!.path));
		await run(engine, "DROP STREAM t", create);
		assert.ok(part!.files.exists(part!.path));
		part!.readers--;
		await until(() => !isThere(store));
	});
});
