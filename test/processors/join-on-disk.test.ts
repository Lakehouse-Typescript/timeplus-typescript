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
