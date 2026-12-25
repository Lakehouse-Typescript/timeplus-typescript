import assert from "node:assert/strict";
import { test } from "node:test";
import { MemoryFiles, type OpenFile } from "../../src/storage/files.ts";
import { TestClient } from "../system/support.ts";

/** Remembers the files and folders that have to survive a crash of the machine. */
class WatchedFiles extends MemoryFiles {
	#synced = new Set<string>();

	override open(path: string, mode: "read" | "write"): OpenFile {
		const file = super.open(path, mode);
		file.sync = () => void this.#synced.add(path);
		return file;
	}

	override write(path: string, bytes: Uint8Array, options?: { sync?: boolean }): void {
		if (options?.sync) this.#synced.add(path);
		super.write(path, bytes);
	}

	syncFolder(path: string): void {
		this.#synced.add(`${path}/`);
	}

	/** Paths without the folder of the table. */
	take(): string[] {
		const paths = Array.from(this.#synced, (path) => path.replace(/^store\/[-\w]{36}\//, "")).sort();
		this.#synced.clear();
		return paths;
	}
}

test("parts that survive a crash of the machine", async () => {
	const files = new WatchedFiles();
	const client = new TestClient({ files });
	await client.run(
		"CREATE STREAM t (a int) ENGINE = MergeTree ORDER BY a SETTINGS fsync_part_directory = 1, min_rows_to_fsync_after_merge = 3",
	);
	files.take();
	await client.run("INSERT INTO t VALUES (1)");
	assert.deepEqual(files.take(), ["", "tmp_insert_all_1_1_0/"]);
	await client.run("INSERT INTO t VALUES (2)");
	files.take();
	await client.run("OPTIMIZE STREAM t FINAL");
	assert.deepEqual(files.take(), ["", "tmp_merge_all_1_2_1/"]);
	await client.run("INSERT INTO t VALUES (3)");
	files.take();
	await client.run("OPTIMIZE STREAM t FINAL");
	const paths = files.take();
	assert.ok(paths.includes("tmp_merge_all_1_3_2/data.bin"), paths.join(" "));
	assert.equal(await client.run("SELECT sum(a) FROM t"), "6");
});

test("limits for the bytes that queries write and read", async () => {
	const client = new TestClient();
	await client.run("CREATE STREAM t (s string CODEC(NONE)) ENGINE = MergeTree ORDER BY s");
	// The first 15,000 of some 20,000 bytes are free.
	const isSlow = async (query: string): Promise<string> => {
		const start = performance.now();
		const result = await client.run(query);
		const time = performance.now() - start;
		assert.ok(time > 300 && time < 3000, String(time));
		return result;
	};
	const insert = "INSERT INTO t SELECT random_string(100) FROM numbers(200)";
	assert.equal(await isSlow(`${insert} SETTINGS max_local_write_bandwidth = 15000`), "");
	assert.equal(await isSlow("SELECT count(), sum(length(s)) FROM t SETTINGS max_local_read_bandwidth = 15000"), "200\t20000");
});

test("the largest column decides about the rows of a block", async () => {
	const client = new TestClient();
	await client.run(
		"CREATE STREAM t (n int, s string) ENGINE = MergeTree ORDER BY n SETTINGS index_granularity = 1000, min_bytes_for_wide_part = 0",
	);
	await client.run("INSERT INTO t SELECT number, repeat('x', 1000) FROM numbers(2500)");
	const sizes = (settings: string): Promise<string> =>
		client.run(`SELECT block_size() AS b, count() FROM t WHERE NOT ignore(s) GROUP BY b ORDER BY b SETTINGS ${settings}`);
	assert.equal(await sizes("max_threads = 1"), "500\t500\n1000\t2000");
	assert.equal(await sizes("max_threads = 1, preferred_max_column_in_block_size_bytes = 300000"), "103\t206\n201\t201\n299\t2093");
	assert.equal(await sizes("preferred_max_column_in_block_size_bytes = 300000, preferred_block_size_bytes = 0"), "2500\t2500");
});

test("broken data is read if nobody wants to know of it", async () => {
	const files = new MemoryFiles();
	const client = new TestClient({ files });
	await client.run("CREATE STREAM t (s string CODEC(NONE)) ENGINE = MergeTree ORDER BY s");
	await client.run("INSERT INTO t VALUES ('abc')");
	const path = files
		.list("store")
		.map((folder) => `store/${folder}/all_1_1_0/data.bin`)
		.find((name) => files.exists(name))!;
	const bytes = files.read(path).slice();
	bytes[bytes.lastIndexOf(0x62)] = 0x42;
	files.write(path, bytes);
	assert.match(await client.run("SELECT s FROM t"), /Checksum doesn't match: corrupted data/);
	assert.equal(await client.run("SELECT s FROM t SETTINGS checksum_on_read = 0"), "aBc");
});

test("only so many queries read many marks of a table at once", async () => {
	const client = new TestClient();
	const limits = "max_concurrent_queries = 1, min_marks_to_honor_max_concurrent_queries = 3, index_granularity = 2";
	await client.run(`CREATE STREAM t (a int) ENGINE = MergeTree ORDER BY a SETTINGS ${limits}`);
	await client.run("INSERT INTO t SELECT number FROM numbers(8)");
	const large = client.run("SELECT sum(sleep_each_row(0.05)) FROM t");
	await new Promise((resolve) => setTimeout(resolve, 100));
	const error = /^Code: 202\. .*Too many simultaneous queries for table default\.t\.0 \([-0-9a-f]{36}\)\. Maximum is: 1\./;
	for (const query of ["SELECT sum(a) FROM t", "EXPLAIN PIPELINE SELECT a FROM t", "EXPLAIN ESTIMATE SELECT a FROM t"]) {
		assert.match(await client.run(query), error);
	}
	assert.equal(await client.run("SELECT sum(a) FROM t WHERE a = 1"), "1");
	assert.equal(await large, "0");
	assert.equal(await client.run("SELECT sum(a) FROM t WHERE a IN (SELECT a FROM t)"), "28");
});
