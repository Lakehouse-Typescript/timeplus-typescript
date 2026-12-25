import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { type EngineOptions, LocalEngine } from "../../src/engine.ts";
import { QueryContext, Session } from "../../src/interpreter/context.ts";
import { executeQuery } from "../../src/interpreter/execute.ts";
import { DiskFiles } from "../../src/storage/disk-files.ts";
import type { PartStore } from "../../src/storage/mergetree/part-store.ts";
import type { MergeTreeTable } from "../../src/storage/mergetree/table.ts";
import type { StreamTable } from "../../src/storage/stream/table.ts";

/** Runs statements and gives the rows of the last one. */
export async function run(engine: LocalEngine, ...statements: string[]): Promise<unknown[][]> {
	let result: unknown[][] = [];
	for (const sql of statements) {
		const { rows } = await executeQuery(sql, new QueryContext(new Session(engine)));
		result = [];
		for await (const { columns, rows: count } of rows ?? []) {
			for (let i = 0; i < count; i++) result.push(columns.map((column) => column.get(i)));
		}
	}
	return result;
}

/** An engine with its data in a new folder. Both are gone after the test. */
export async function openOnDisk(t: Pick<TestContext, "after">, options: EngineOptions = {}): Promise<LocalEngine> {
	const folder = mkdtempSync(join(tmpdir(), "timeplus-merges-"));
	const disks = { open: (path: string) => new DiskFiles(path), customFolder: join(folder, "disks") };
	const engine = new LocalEngine({ files: DiskFiles.alone(join(folder, "data")), disks, ...options });
	await engine.start();
	t.after(async () => {
		await engine.stop();
		rmSync(folder, { recursive: true, force: true });
	});
	return engine;
}

/** The parts of a table, or of the first shard of a stream. */
export function storeOf(engine: LocalEngine, name: string): PartStore {
	const table = engine.catalog.find({ database: "default", name }) as MergeTreeTable | StreamTable;
	return ("shards" in table ? table.shards[0]!.storage! : table).store;
}
