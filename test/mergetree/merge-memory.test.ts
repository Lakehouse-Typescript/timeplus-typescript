import assert from "node:assert/strict";
import { test } from "node:test";
import type { LocalEngine } from "../../src/engine.ts";
import { type MergeRunner, mergesHere } from "../../src/storage/mergetree/merge-runner.ts";
import { openOnDisk, run } from "./engine.ts";

const levels = async (engine: LocalEngine, name: string): Promise<unknown[]> =>
	(await run(engine, `SELECT level FROM system.parts WHERE active AND table = '${name}' ORDER BY name`)).flat();

async function until(isTrue: () => boolean | Promise<boolean>): Promise<void> {
	while (!(await isTrue())) await new Promise((done) => setTimeout(done, 20));
}

test("no merge begins while others have more memory than merges may take", { timeout: 60_000 }, async (t) => {
	const memoryLimits = { total: 0, query: 0, merges: 0 };
	let memory = 0;
	const gate = Promise.withResolvers<void>();
	// The engine cannot stop before the merge ends.
	t.after(() => gate.resolve());
	/** Stops in the middle of the first merge, which has read some blocks by then. */
	const merges: MergeRunner = {
		...mergesHere,
		merge: (request) => {
			if (memory > 0) return mergesHere.merge(request);
			const pause = async (): Promise<void> => {
				memory = request.progress.memory;
				await gate.promise;
				await request.pause();
			};
			return mergesHere.merge({ ...request, pause });
		},
	};
	const engine = await openOnDisk(t, { memoryLimits, merges });
	const tree = "ENGINE = MergeTree ORDER BY a";
	const never = `${tree} SETTINGS max_bytes_to_merge_at_max_space_in_pool = 1`;
	const soon = `${tree} SETTINGS min_age_to_force_merge_seconds = 1, min_age_to_force_merge_on_partition_only = 1`;
	for (const [name, settings] of [
		["running", never],
		["waiting", never],
		["old", soon],
	] as const) {
		// The last one is merged without being asked. That must not be the merge that is held.
		if (name === "old") await until(() => memory > 0);
		await run(engine, `CREATE STREAM ${name} (a int64, b int64) ${settings}`);
		for (let part = 0; part < 2; part++) await run(engine, `INSERT INTO ${name} SELECT number, ${part} FROM numbers(1000)`);
		if (name === "running") void run(engine, "OPTIMIZE STREAM running FINAL");
		memoryLimits.merges = name === "running" ? 0 : memory;
	}

	const optimize = "OPTIMIZE STREAM waiting FINAL SETTINGS optimize_throw_if_noop = 1";
	await assert.rejects(run(engine, optimize), {
		message: /Current background tasks memory usage \((.*) KiB\) is more than the limit \(\1 KiB\)\. Cannot select parts for optimization/,
	});
	// Mutations are not held up, as in Proton.
	await run(engine, "ALTER STREAM waiting DELETE WHERE a = 1 SETTINGS mutations_sync = 1");
	await new Promise((done) => setTimeout(done, 2500));
	assert.deepEqual(
		[await levels(engine, "waiting"), await levels(engine, "old")],
		[
			[0, 0],
			[0, 0],
		],
	);

	gate.resolve();
	await until(async () => (await levels(engine, "running")).length === 1);
	await run(engine, optimize);
	assert.deepEqual(await levels(engine, "waiting"), [1]);
	await until(async () => (await levels(engine, "old")).length === 1);
});
