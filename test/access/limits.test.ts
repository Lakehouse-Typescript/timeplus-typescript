import assert from "node:assert/strict";
import { test } from "node:test";
import { MemoryFiles } from "../../src/storage/files.ts";
import { Server } from "./support.ts";

/** Limits that a server can have for all queries. Each of them takes rows away from a query or refuses it. */
const limits = {
	max_rows_to_read: "3",
	max_rows_to_read_leaf: "3",
	max_bytes_to_read: "20",
	read_overflow_mode: "break",
	read_overflow_mode_leaf: "break",
	max_result_rows: "2",
	result_overflow_mode: "break",
	limit: "2",
	offset: "1",
	max_rows_to_group_by: "1",
	group_by_overflow_mode: "any",
	max_rows_in_set: "1",
	set_overflow_mode: "break",
	max_rows_in_join: "1",
	join_overflow_mode: "break",
	max_rows_in_distinct: "1",
	distinct_overflow_mode: "break",
	max_rows_to_sort: "2",
	sort_overflow_mode: "break",
	max_columns_to_read: "1",
	max_partitions_to_read: "1",
	min_execution_speed: "1000000000",
	timeout_before_checking_execution_speed: "0",
	max_execution_time: "100",
	timeout_overflow_mode: "break",
	force_primary_key: "1",
	force_index_by_date: "1",
};

const without = `SET ${Object.entries(limits)
	.map(([name, value]) => `${name} = ${/^\d+$/.test(value) ? "0" : "'throw'"}`)
	.join(", ")}`;

/** A server with all limits, on which only `free` has none. */
class LimitedServer extends Server {
	constructor(files = new MemoryFiles(), more: Record<string, string> = {}) {
		super(files, { files, settings: { ...limits, ...more } });
	}

	async free(...statements: readonly string[]): Promise<string> {
		const result = await this.as("proton@free", without, ...statements);
		assert.doesNotMatch(result, /^Code:/, statements.join("; "));
		return result;
	}

	/** Waits until a query gives what it should. */
	async becomes(query: string, expected: string): Promise<void> {
		let found = "";
		for (let i = 0; i < 100; i++) {
			found = await this.free(query);
			if (found === expected) return;
			await new Promise((resolve) => setTimeout(resolve, 50));
		}
		assert.equal(found, expected, query);
	}
}

const columns = "(k int, p int, v int, s string DEFAULT to_string(k), t datetime DEFAULT now())";

const engines: Record<string, string> = {
	MergeTree: "ENGINE = MergeTree PARTITION BY p ORDER BY k SETTINGS index_granularity = 4",
	ReplacingMergeTree: "ENGINE = ReplacingMergeTree PARTITION BY p ORDER BY k SETTINGS index_granularity = 4",
	Memory: "ENGINE = Memory",
	Join: "ENGINE = Join(ANY, LEFT, k)",
	stream: "PARTITION BY p SETTINGS flush_threshold_ms = 20, index_granularity = 4",
	"stream with shards": "PARTITION BY p SETTINGS flush_threshold_ms = 20, index_granularity = 4, shards = 2",
	versioned_kv: "PRIMARY KEY k SETTINGS flush_threshold_ms = 20, index_granularity = 4, mode = 'versioned_kv'",
	changelog_kv: "PRIMARY KEY k SETTINGS flush_threshold_ms = 20, index_granularity = 4, mode = 'changelog_kv'",
};

/** What a user changes, who sees only odd keys, with the change of the count and of the sums of `k` and `v` for everybody. */
const changes: readonly (readonly [sql: string, rows: number, keys: number, values: number])[] = [
	["ALTER STREAM d.t UPDATE v = v + 1 WHERE k < 10", 0, 0, 10],
	["ALTER STREAM d.t DELETE WHERE k >= 38", -2, -77, -2],
	["DELETE FROM d.t WHERE k = 36", -1, -36, -1],
	["ALTER STREAM d.t ADD COLUMN c int DEFAULT k * 2", 0, 0, 0],
	["ALTER STREAM d.t MATERIALIZE COLUMN c", 0, 0, 0],
	["ALTER STREAM d.t MODIFY COLUMN v int64", 0, 0, 0],
	["ALTER STREAM d.t ADD INDEX i v TYPE minmax GRANULARITY 1", 0, 0, 0],
	["ALTER STREAM d.t MATERIALIZE INDEX i", 0, 0, 0],
	["ALTER STREAM d.t MODIFY TTL t + INTERVAL 1 YEAR", 0, 0, 0],
	["ALTER STREAM d.t MATERIALIZE TTL", 0, 0, 0],
	["ALTER STREAM d.t RENAME COLUMN s TO r", 0, 0, 0],
	["ALTER STREAM d.t CLEAR COLUMN c IN PARTITION 1", 0, 0, 0],
	["ALTER STREAM d.t DROP COLUMN c", 0, 0, 0],
	["OPTIMIZE STREAM d.t FINAL", 0, 0, 0],
	["ALTER STREAM d.t DETACH PARTITION 1", 0, 0, 0],
	["ALTER STREAM d.t ATTACH PARTITION 1", 0, 0, 0],
	["ALTER STREAM d.t DELETE WHERE k = 12", -1, -12, -1],
];

for (const [name, engine] of Object.entries(engines)) {
	test(`no change of a table loses rows that limits or a policy hide: ${name}`, async () => {
		const files = new MemoryFiles();
		let server = new LimitedServer(files);
		const isStream = !engine.startsWith("ENGINE");
		await server.free(
			"CREATE DATABASE d",
			`CREATE STREAM d.t ${columns} ${engine}`,
			"CREATE USER u",
			"GRANT ALL ON *.* TO u",
			"CREATE ROW POLICY some ON d.t USING k % 2 = 1 TO u",
			"CREATE ROW POLICY all ON d.t USING 1 TO proton",
			"INSERT INTO d.t (k, p, v) SELECT number, number % 2, 1 FROM numbers(20)",
			"INSERT INTO d.t (k, p, v) SELECT number + 20, number % 2, 1 FROM numbers(20)",
		);
		const sum = `SELECT count(), sum(k), sum(v) FROM ${isStream ? "table(d.t)" : "d.t"}`;
		const parts = "SELECT sum(rows) FROM system.parts WHERE database = 'd' AND active";
		if (isStream) await server.becomes(parts, "40");
		let [rows, keys, values] = [40, 780, 40];
		await server.becomes(sum, `${rows}\t${keys}\t${values}`);
		for (const [sql, ...by] of changes) {
			// Rows in the other folder are not lost, but a stream cannot take them back.
			if (isStream && sql.includes("DETACH")) continue;
			const answer = await server.as("u", sql.startsWith("ALTER") ? `${sql} SETTINGS mutations_sync = 2` : sql);
			if (answer.startsWith("Code:")) assert.match(answer, /^Code: (10|36|48|80|341)\. /, sql);
			else if (!sql.includes("DETACH")) {
				rows += by[0];
				keys += by[1];
				values += by[2];
			}
			if (!sql.includes("DETACH")) await server.becomes(sum, `${rows}\t${keys}\t${values}`);
		}
		assert.ok(rows < 40 || isStream);
		if (engine.includes("Memory")) return;
		await server.stop();
		server = new LimitedServer(files);
		await server.start();
		await server.becomes(sum, `${rows}\t${keys}\t${values}`);
		await server.stop();
	});
}

test("a change that takes too long ends with an error, and all rows stay as they were", async () => {
	const server = new LimitedServer();
	await server.free(
		"CREATE DATABASE d",
		"CREATE STREAM d.t (k int, v int) ENGINE = Memory",
		"INSERT INTO d.t SELECT number, 1 FROM numbers(4) SETTINGS max_block_size = 1",
	);
	const slow =
		"ALTER STREAM d.t UPDATE v = 2 WHERE sleep_each_row(0.4) = 0 SETTINGS max_execution_time = 1, timeout_overflow_mode = 'break'";
	assert.match(await server.as("proton", slow), /TIMEOUT_EXCEEDED/);
	assert.equal(await server.free("SELECT count(), sum(v) FROM d.t"), "4\t4");
});

test("limits for queries do not end a view", async () => {
	const server = new LimitedServer(new MemoryFiles(), { max_execution_time: "1", timeout_overflow_mode: "throw" });
	await server.free(
		"CREATE DATABASE d",
		"CREATE STREAM d.s (a int, b int)",
		"CREATE MATERIALIZED VIEW d.v AS SELECT a, b FROM d.s",
		"CREATE MATERIALIZED VIEW d.w AS SELECT count() AS n FROM d.s",
	);
	for (let i = 0; i < 5; i++) {
		await server.free(`INSERT INTO d.s (a, b) SELECT number, ${i} FROM numbers(4)`);
		await new Promise((resolve) => setTimeout(resolve, 300));
	}
	await server.becomes("SELECT count(), uniq_exact(a, b) FROM table(d.v)", "20\t20");
	await server.becomes("SELECT max(n) FROM table(d.w)", "20");
	await server.free("DROP DATABASE d CASCADE");
});
