import assert from "node:assert/strict";
import { after, test } from "node:test";
import { engineWithUsers, runInSession } from "../../conformance/local.ts";
import { bytesToString, decodeUtf8, encodeUtf8 } from "../../src/common/bstr.ts";
import { toDbError } from "../../src/common/errors.ts";
import { Session } from "../../src/interpreter/context.ts";
import { MemoryFiles } from "../../src/storage/files.ts";

// The expected rows and errors come from Proton 3.0.33.

const engine = engineWithUsers({ temporary: { files: new MemoryFiles() } });
const session = new Session(engine, "proton");
engine.access!.enter(session);
after(() => {
	assert.equal(engine.temporary!.bytes, 0);
	assert.equal(engine.temporary!.counts.get("TotalTemporaryFiles"), 0);
});

async function run(sql: string, settings: Readonly<Record<string, string>>): Promise<string> {
	try {
		return decodeUtf8(bytesToString(await runInSession(session, encodeUtf8(sql), "TSV", { max_threads: "1", ...settings }))).trimEnd();
	} catch (error) {
		return decodeUtf8(toDbError(error).display());
	}
}

/** How many files a query makes. */
async function filesOf(sql: string, settings: Readonly<Record<string, string>>): Promise<number> {
	const count = (): number => engine.counters.get("ExternalProcessingFilesTotal");
	const before = count();
	await run(sql, settings);
	return count() - before;
}

const sorts = { max_bytes_before_external_sort: "1", max_block_size: "100" };

test("sorted rows on disk come in the order and the blocks that they have in memory", async () => {
	for (const sql of [
		"SELECT number * 7 % 1000 AS a, number, 'c' AS c, row_number_in_block() FROM numbers(1000) ORDER BY a DESC",
		"SELECT number % 3 AS a, number FROM numbers(1000) ORDER BY a",
		"SELECT if(number % 7 = 0, null, number % 10) AS a, to_low_cardinality(to_string(number % 5)) AS b, [number] AS c, (number, 'x') AS d, number FROM numbers(1000) ORDER BY a NULLS FIRST, b DESC, number",
		"SELECT city_hash64(number) AS h FROM numbers(1000) ORDER BY h LIMIT 150, 300",
		"SELECT number % 10 AS a, number FROM numbers(1000) ORDER BY a, number DESC LIMIT 2 BY a",
		"SELECT number % 4 AS a, finalize_aggregation(s) FROM (SELECT number, avg_state(number) AS s FROM numbers(1000) GROUP BY number) ORDER BY a, number",
	]) {
		const numbered = `SELECT *, row_number_in_block() FROM (${sql})`;
		const expected = await run(numbered, { max_block_size: "100" });
		assert.doesNotMatch(expected, /^Code/);
		assert.equal(await run(numbered, sorts), expected, sql);
		assert.ok((await filesOf(sql, sorts)) > 0, sql);
	}
});

test("limits of files", async () => {
	const sql = "SELECT number FROM numbers(1000) ORDER BY city_hash64(number)";
	assert.match(
		await run(sql, { ...sorts, max_temp_data_on_disk_size_for_query: "1000" }),
		/^Code: 396\. DB::Exception: Limit for temporary files size exceeded \(would consume \d+ \/ 1000 bytes\)/,
	);
	assert.equal(await filesOf(`${sql} LIMIT 50`, { ...sorts, max_bytes_before_external_sort: "1000000" }), 0);
});

test("nothing stays of a query that ends early", async () => {
	const sql = "SELECT number FROM numbers(1000) ORDER BY city_hash64(number)";
	assert.match(await run(`SELECT throw_if(number = 5) FROM (${sql})`, sorts), /^Code: 395/);
	assert.equal((await run(`SELECT * FROM (${sql}) LIMIT 3`, sorts)).split("\n").length, 3);
	assert.equal(engine.temporary!.bytes, 0);
});
