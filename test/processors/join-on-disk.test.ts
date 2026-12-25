import assert from "node:assert/strict";
import { after, test } from "node:test";
import { engineWithUsers, runInSession } from "../../conformance/local.ts";
import { bytesToString, decodeUtf8, encodeUtf8 } from "../../src/common/bstr.ts";
import { toDbError } from "../../src/common/errors.ts";
import { Session } from "../../src/interpreter/context.ts";
import { MemoryFiles } from "../../src/storage/files.ts";
import { run as runInMemory } from "./support.ts";

// The expected rows and errors come from Proton 3.0.33.

const engine = engineWithUsers({ temporary: { files: new MemoryFiles() } });
const session = new Session(engine, "proton");
engine.access!.enter(session);
after(() => {
	assert.equal(engine.temporary!.bytes, 0);
	assert.equal(engine.temporary!.counts.get("TotalTemporaryFiles"), 0);
});

type Changed = Readonly<Record<string, string>>;

async function run(sql: string, settings: Changed): Promise<string> {
	try {
		return decodeUtf8(bytesToString(await runInSession(session, encodeUtf8(sql), "TSV", { max_threads: "1", ...settings }))).trimEnd();
	} catch (error) {
		return decodeUtf8(toDbError(error).display());
	}
}

/** How much a query adds to a number in `system.events`. */
async function eventsOf(
	event: "ExternalProcessingFilesTotal" | "ExternalJoinWritePart" | "ExternalJoinMerge",
	sql: string,
	settings: Changed,
): Promise<number> {
	const before = engine.counters.get(event);
	await run(sql, settings);
	return engine.counters.get(event) - before;
}

/** Runs a query with files and without them. */
async function both(sql: string, settings: Changed): Promise<string> {
	const result = await run(sql, settings);
	assert.equal(await runInMemory(sql, { max_threads: "1", ...settings }), result, sql);
	return result;
}

const short = (rows: string): string => rows.replaceAll("\t", " ").replaceAll("\n", ";");

test("buckets of keys on disk", async () => {
	assert.equal(
		short(
			await both(
				"SELECT a, x, y FROM (SELECT number * 7 % 10 AS a, number AS x FROM numbers(12)) AS l FULL JOIN (SELECT number * 3 % 14 AS a, number AS y FROM numbers(12)) AS r USING (a)",
				{ join_algorithm: "grace_hash", max_rows_in_join: "4", max_block_size: "5" },
			),
		),
		"0 0 0;7 1 7;0 10 0;7 11 7;12 0 4;5 5 11;2 6 10;9 7 3;10 0 8;13 0 9;4 2 6;3 9 1;1 3 5;6 8 2;8 4 0",
	);
	assert.equal(
		short(
			await both(
				"SELECT k, x, y FROM (SELECT to_string(number % 7) AS k, number AS x FROM numbers(8)) AS l ANY LEFT JOIN (SELECT to_string(number % 9) AS k, number AS y FROM numbers(20)) AS r USING (k)",
				{ join_algorithm: "grace_hash", max_bytes_in_join: "9000", max_block_size: "6" },
			),
		),
		"4 4 4;2 2 2;1 1 19;0 0 0;0 7 0;3 3 3;5 5 5;6 6 15",
	);
});

test("numbers of buckets", async () => {
	const sql =
		"SELECT count() FROM (SELECT number AS a FROM numbers(100)) AS l INNER JOIN (SELECT number AS a FROM numbers(100)) AS r USING (a)";
	const settings = { join_algorithm: "grace_hash", max_rows_in_join: "20" };
	const files = (changed: Changed): Promise<number> =>
		eventsOf("ExternalProcessingFilesTotal", sql, { join_algorithm: "grace_hash", ...changed });
	assert.equal(await both(sql, settings), "100");
	assert.equal(
		(await run(sql, { ...settings, grace_hash_join_max_buckets: "2" })).replace(/ \(version .*/, ""),
		"Code: 290. DB::Exception: Too many grace hash join buckets (4 > 2), consider increasing grace_hash_join_max_buckets or max_rows_in_join/max_bytes_in_join: While executing DelayedJoinedBlocksTransform. (LIMIT_EXCEEDED)",
	);
	assert.equal(await files({}), 2);
	assert.equal(await files({ grace_hash_join_initial_buckets: "5" }), 16);
	assert.equal(await files({ grace_hash_join_initial_buckets: "5", grace_hash_join_max_buckets: "4" }), 8);
});

test("joins that cannot be split", async () => {
	const settings = { join_algorithm: "grace_hash" };
	const sides = "(SELECT number AS a, number AS x FROM numbers(3)) AS l";
	assert.match(
		await run(`SELECT count() FROM ${sides} INNER JOIN numbers(3) AS r ON l.a = r.number OR l.x = r.number`, settings),
		/^Code: 48\. DB::Exception: Only `hash` join supports multiple ORs for keys in JOIN ON section/,
	);
	assert.match(
		await run(`SELECT count() FROM ${sides} ASOF JOIN (SELECT 1 AS a, 2 AS b) AS r ON l.a = r.a AND l.x < r.b`, settings),
		/^Code: 48\. DB::Exception: Can't execute any of specified join algorithms \(GRACE_HASH\)/,
	);
	assert.match(
		await run(
			`SELECT l.a, n FROM ${sides} JOIN (SELECT number, count() AS n FROM numbers(3) GROUP BY number WITH TOTALS) AS r ON l.a = r.number`,
			settings,
		),
		/^Code: 48\. DB::Exception: Current join algorithm is supported only for pipelines without totals/,
	);
});

test("a right side that is sorted on disk", async () => {
	const settings = { join_algorithm: "partial_merge", max_block_size: "5", max_rows_in_join: "6" };
	const sql =
		"SELECT a, x, y FROM (SELECT number * 7 % 10 AS a, number AS x FROM numbers(12)) AS l FULL JOIN (SELECT number * 3 % 8 AS a, number AS y FROM numbers(24)) AS r USING (a)";
	const small = { ...settings, partial_merge_join_rows_in_right_blocks: "4", join_on_disk_max_files_to_merge: "2" };
	const rows =
		"0 0 0;0 0 8;0 0 16;1 3 3;1 3 11;1 3 19;4 2 4;4 2 12;4 2 20;7 1 5;7 1 13;7 1 21;8 4 0;2 6 6;2 6 14;2 6 22;3 9 1;3 9 9;3 9 17;5 5 7;5 5 15;5 5 23;6 8 2;6 8 10;6 8 18;9 7 0;0 10 0;0 10 8;0 10 16;7 11 5;7 11 13;7 11 21";
	assert.equal(short(await both(sql, small)), rows);
	assert.equal(short(await both(sql, { ...small, temporary_files_codec: "NONE" })), rows);
	assert.equal(await eventsOf("ExternalJoinMerge", sql, small), 1);
	assert.equal(await eventsOf("ExternalJoinWritePart", sql, small), 13);
	assert.equal(await eventsOf("ExternalProcessingFilesTotal", sql, small), 13);
	assert.equal(await eventsOf("ExternalProcessingFilesTotal", sql, { join_algorithm: "partial_merge" }), 0);
});

test("equal keys of a merge that can be null", async () => {
	assert.equal(
		short(
			await both(
				"SELECT k, x, y FROM (SELECT if(number % 3 = 0, null, number % 4) AS k, number AS x FROM numbers(8)) AS l LEFT JOIN (SELECT if(number % 4 = 0, null, number % 5) AS k, number AS y FROM numbers(20)) AS r ON l.k = r.k",
				{ join_algorithm: "partial_merge", max_bytes_in_join: "100", max_block_size: "4", partial_merge_join_rows_in_right_blocks: "3" },
			),
		),
		"1 1 1;1 1 11;1 1 6;2 2 17;2 2 2;2 2 7;\\N 0 0;\\N 3 0;0 4 15;0 4 5;0 4 10;1 5 1;1 5 11;1 5 6;3 7 13;3 7 3;3 7 18;\\N 6 0",
	);
});

test("a join goes over from a hash table to sorting", async () => {
	const sql =
		"SELECT k, x, y FROM (SELECT to_string(number % 7) AS k, number AS x FROM numbers(8)) AS l ANY LEFT JOIN (SELECT to_string(number % 9) AS k, number AS y FROM numbers(20)) AS r USING (k)";
	const settings = { join_algorithm: "auto", max_block_size: "6" };
	const files = (changed: Changed): Promise<number> => eventsOf("ExternalJoinWritePart", sql, { ...settings, ...changed });
	assert.equal(short(await both(sql, { ...settings, max_rows_in_join: "5" })), "0 0 0;1 1 1;2 2 2;3 3 3;4 4 4;5 5 5;0 7 0;6 6 6");
	assert.ok((await files({ max_rows_in_join: "5" })) > 0);
	assert.ok((await files({ default_max_bytes_in_join: "100" })) > 0);
	assert.equal(await files({}), 0);
});

test("settings of a merge", async () => {
	const sql = "SELECT count() FROM numbers(3) AS l JOIN numbers(3) AS r USING (number)";
	const errorOf = async (changed: Changed): Promise<string> =>
		(await run(sql, { join_algorithm: "partial_merge", ...changed })).replace(/ \(version .*/, "");
	assert.equal(
		await errorOf({ partial_merge_join_rows_in_right_blocks: "0" }),
		"Code: 12. DB::Exception: partial_merge_join_rows_in_right_blocks cannot be zero. (PARAMETER_OUT_OF_BOUND)",
	);
	assert.equal(
		await errorOf({ join_on_disk_max_files_to_merge: "1" }),
		"Code: 12. DB::Exception: max_files_to_merge cannot be less than 2. (PARAMETER_OUT_OF_BOUND)",
	);
	assert.match(await errorOf({ default_max_bytes_in_join: "0" }), /No limit for MergeJoin/);
	assert.equal(await errorOf({ default_max_bytes_in_join: "0", max_rows_in_join: "2" }), "3");
	assert.match(await errorOf({ max_rows_in_join: "2", temporary_files_codec: "abc" }), /^Code: 432\. DB::Exception: Unknown codec family/);
});

test("rows of the left side with a match are not given again when a chunk ends behind them", async () => {
	assert.equal(
		short(
			await both("SELECT l.k, v FROM (SELECT 1 AS k FROM numbers(5)) AS l LEFT JOIN (SELECT 1 AS k, 7 AS v) AS r ON l.k = r.k", {
				join_algorithm: "partial_merge",
				max_joined_block_size_rows: "3",
			}),
		),
		"1 7;1 7;1 7;1 7;1 7",
	);
});

test("nothing stays of a join that ends early", async () => {
	const sql =
		"SELECT x, y FROM (SELECT number AS x FROM numbers(1000)) AS l JOIN (SELECT number AS y FROM numbers(1000)) AS r ON l.x = r.y";
	for (const join_algorithm of ["grace_hash", "partial_merge"]) {
		const settings = { join_algorithm, max_rows_in_join: "100", max_block_size: "50" };
		assert.match(await run(`SELECT throw_if(x = 700) FROM (${sql})`, settings), /^Code: 395/);
		assert.equal((await run(`${sql} LIMIT 3`, settings)).split("\n").length, 3);
		assert.match(await run(sql.replace("number AS y", "throw_if(number = 900) AS y"), settings), /^Code: 395/);
		assert.equal(engine.temporary!.bytes, 0);
	}
});

test("sizes of the right side are those that Proton counts", async () => {
	const sizes = [
		["if(number < 1, null, to_string(number))", 15456],
		["if(number = 5, null, to_string(number))", 11616],
		["number::low_cardinality(nullable(uint16))", 11562],
		["(number + 1)::low_cardinality(nullable(uint16))", 11565],
	] as const;
	for (const [value, bytes] of sizes) {
		const sql = `SELECT count() FROM (SELECT number AS k FROM numbers(3)) AS l ANY LEFT JOIN (SELECT number AS k, ${value} AS y FROM numbers(10)) AS r ON l.k = r.k WHERE NOT ignore(y)`;
		const settings = { join_algorithm: "grace_hash", grace_hash_join_max_buckets: "1" };
		assert.match(await run(sql, { ...settings, max_bytes_in_join: String(bytes) }), /Too many grace hash join buckets/);
		assert.equal(await run(sql, { ...settings, max_bytes_in_join: String(bytes + 1) }), "3");
	}
	const built = [
		["to_string(number % 400)::low_cardinality(string)", "410.63 KiB"],
		["if(number % 3 = 0, null, number % 400)::low_cardinality(nullable(uint16))", "406.44 KiB"],
	] as const;
	for (const [value, bytes] of built) {
		const sql = `SELECT count() FROM (SELECT number AS k FROM numbers(3)) AS l ANY JOIN (SELECT number + 1 AS k, ${value} AS y FROM numbers(3000)) AS r ON l.k = r.k WHERE NOT ignore(y)`;
		const error = await run(sql, { join_algorithm: "hash", max_bytes_in_join: "100000" });
		assert.ok(error.includes(`Limit for JOIN exceeded, max bytes: 97.66 KiB, current bytes: ${bytes}`), error);
	}
});
