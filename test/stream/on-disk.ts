import { join, resolve } from "node:path";
import type { EngineOptions } from "../../src/engine.ts";
import { DiskFiles } from "../../src/storage/disk-files.ts";
import { MergeThreads } from "../../src/storage/threads/merge-threads.ts";
import { StreamClient } from "./client.ts";
import "./disk-hooks.ts";

/** An engine on the disk, with a thread that is ready to write parts. */
export async function startOnDisk(folder: string, log?: EngineOptions["log"]): Promise<StreamClient> {
	const file = resolve(import.meta.dirname, "disk-hooks.ts");
	const merges = () => new MergeThreads({ startSize: 0, leastSize: 0, most: 1, patience: 60_000, file });
	const client = await StreamClient.start(DiskFiles.alone(join(folder, "data")), () => ({ merges: merges(), ...(log && { log }) }));
	await startThread(client);
	return client;
}

/** Only a merge starts a thread. */
export async function startThread(client: StreamClient): Promise<void> {
	if (!client.engine.catalog.find({ database: "default", name: "merged" })) {
		await client.run("create stream merged (id int32) engine = MergeTree order by id", "insert into merged values (1)");
	}
	const error = await client.run("optimize stream merged final");
	if (error) throw new Error(error);
}
