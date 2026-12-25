import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { after, test } from "node:test";
import { DiskFiles } from "../../src/storage/disk-files.ts";
import { StreamClient } from "./client.ts";
import { moments, setHooks } from "./disk-hooks.ts";

const root = mkdtempSync(join(tmpdir(), "timeplus-killed-"));
process.env.DISK_HOOKS = join(root, "hooks.json");
after(() => rmSync(root, { recursive: true, force: true }));

/** Runs `killed-engine.ts` and says which signal ended it. */
const runEngine = (folder: string, statement: string): Promise<{ signal: string | undefined; output: string }> =>
	new Promise((resolve) => {
		const program = join(import.meta.dirname, "killed-engine.ts");
		const args = ["--experimental-strip-types", "--no-warnings", program, folder, statement];
		execFile(process.execPath, args, { timeout: 60_000 }, (error, stdout, stderr) => {
			resolve({ signal: error?.signal ?? undefined, output: stdout + stderr });
		});
	});

const open = (folder: string): Promise<StreamClient> => StreamClient.start(DiskFiles.alone(join(folder, "data")));

// Each record becomes three parts, and is there once after the next start.
for (const isLeft of [false, true]) {
	const others = isLeft ? ", and other rows could not be written" : "";
	for (const [i, moment] of moments.entries()) {
		test(`new rows are there once if the process is killed ${moment}${others}`, async () => {
			const folder = join(root, `${isLeft} ${i}`);
			// The partition 3 cannot be written, 0 can.
			const refuses = isLeft ? "/tmp_insert_(t\\d+_)?3_" : undefined;
			setHooks({ ...(refuses && { refuses }) });
			const before = await open(folder);
			await before.fill("a", "create stream a (id int32) partition by id % 4", "insert into a (id) values (1), (2)");
			await before.run("insert into a (id) values (3), (4)");
			const { uuid } = before.stream("a").id;
			await before.engine.stop();
			const saved = readFileSync(join(folder, `data/store/${uuid}/0/committed_sn.txt`), "latin1").split("\n")[1];
			assert.equal(saved, isLeft ? "1" : "2");

			setHooks({ ...(refuses && { refuses }), killsAt: moment });
			const { signal, output } = await runEngine(folder, "insert into a (id) values (5), (6), (8)");
			assert.deepEqual([signal, output], ["SIGKILL", ""]);
			const names = readdirSync(folder, { recursive: true }).map((path) => basename(String(path)));
			assert.equal(names.filter((name) => name.startsWith("tmp_insert_t")).length, [1, 1, 3, 3, 2][i]);

			setHooks({});
			const client = await open(folder);
			assert.equal(await client.run("select id, _tp_sn from table(a) order by id"), "1\t1\n2\t1\n3\t2\n4\t2\n5\t3\n6\t3\n8\t3");
			const [shard] = client.stream("a").shards;
			assert.deepEqual([shard!.hasRowsLeft, shard!.committedSn], [false, 3]);
			const { files, folder: parts } = shard!.storage!.store;
			assert.deepEqual(
				files.list(parts).filter((name) => name.startsWith("tmp")),
				[],
			);
			await client.engine.stop();
		});
	}
}
