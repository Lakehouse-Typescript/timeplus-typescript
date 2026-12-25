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

const groups = {
	max_bytes_before_external_group_by: "1",
	group_by_two_level_threshold: "10",
	max_block_size: "20",
	collect_hash_table_stats_during_aggregation: "0",
};

test("groups on disk come in the order of their buckets", async () => {
	const sql = "SELECT number % 20 + 100000 AS k, any(number), any_last(number) FROM numbers(60) GROUP BY k";
	assert.equal(
		(await run(sql, groups)).replaceAll("\n", ";").replaceAll("\t", " "),
		"100004 4 44;100013 13 53;100000 0 40;100009 9 49;100018 18 58;100012 12 52;100005 5 45;100008 8 48;100001 1 41;100019 19 59;" +
			"100006 6 46;100015 15 55;100016 16 56;100002 2 42;100011 11 51;100014 14 54;100007 7 47;100017 17 57;100010 10 50;100003 3 43",
	);
	assert.equal(await filesOf(sql, groups), 4);
});

test("states on disk give the results that they give in memory", async () => {
	const functions = [
		"count(), count(o), sum(i), sum(u), round(sum(f), 6), sum(d), avg(i), avg(o), avg(d), sum(-u), sum_if(i, i % 3 = 0), count_if(o > 5)",
		"min(i), max(u), min(f), max(d), min(s), max(o), arg_min(s, i), arg_max(i, s), arg_max(f, i), min(t), min(a)",
		"array_sort(group_array(i)), length(group_array(3)(s)), array_sort(group_uniq_array(i % 3)), uniq(i), uniq_exact(s), unique_combined(i), count_distinct(i % 3)",
		"quantile_exact(i), quantile_t_digest(f), median(i), round(stddev_pop(f), 6), sum_map([i % 3], [1]), round(sum_kahan(f), 6), group_bit_xor(u), max(l)",
		"sum_or_null_if(i, i > 1000), avg_or_default(o), sum_array([i, 1]), finalize_aggregation(sum_state(i)), sum_count(i)",
	];
	const keys = ["to_string(n)", "if(n = 7, null, n)", "n, to_string(n)", "to_low_cardinality(to_string(n))", "n, if(n = 7, null, i % 2)"];
	for (const [key, list] of [...functions.map((list) => ["n", list]), ...keys.map((key, i) => [key, functions[i % 2]!])]) {
		const sql = `SELECT ${key}, ${list} FROM (
			SELECT to_uint32(number % 50) AS n, to_int64(number) * 1000003 - 7000000 AS i, to_uint32(number) * 4000000 AS u, number / 3 AS f,
				to_decimal64(number, 2) AS d, to_string(number * 7919 % 1000) AS s, if(number % 5 = 0, null, to_int16(number)) AS o,
				to_datetime(number * 100000, 'UTC') AS t, [number, number + 1] AS a, to_low_cardinality(to_string(number % 9)) AS l
			FROM numbers(400)
		) GROUP BY ${key} ORDER BY ${key}`;
		const expected = await run(sql, { max_block_size: "60" });
		assert.doesNotMatch(expected, /^Code/, sql);
		assert.equal(await run(sql, { ...groups, max_block_size: "60" }), expected, sql);
	}
});

test("sets of keys and too many groups with groups on disk", async () => {
	const settings = { ...groups, max_block_size: "60" };
	for (const by of ["GROUP BY k", "GROUP BY ROLLUP(k, b)", "GROUP BY CUBE(k, b)", "GROUP BY GROUPING SETS ((k, b), (k), ())"]) {
		const b = by.includes("b)") ? "b" : "any(b)";
		const sql = `SELECT * FROM (SELECT k, ${b} AS x, count(), sum(number) AS s FROM (SELECT number, to_uint32(number % 50) AS k, number % 2 AS b FROM numbers(400)) ${by}) ORDER BY k, x, s`;
		const expected = await run(sql, { max_block_size: "60" });
		assert.doesNotMatch(expected, /^Code/, sql);
		assert.equal(await run(sql, settings), expected, sql);
		assert.ok((await filesOf(sql, settings)) > 0, sql);
	}
	// a limit counts the groups since the last file
	const sql = "SELECT sum(c), count() FROM (SELECT to_uint32(number % 120) AS k, count() AS c FROM numbers(400) GROUP BY k)";
	const limited = { ...groups, max_rows_to_group_by: "70" };
	assert.equal(await run(sql, { ...limited, max_block_size: "60" }), "400\t120");
	assert.match(await run(sql, { ...limited, max_block_size: "80" }), /Limit for rows to GROUP BY exceeded: has 80 rows, maximum: 70/);
	assert.equal(await run(sql, { ...limited, max_block_size: "80", group_by_overflow_mode: "any" }), "80\t80");
	assert.equal(await run(sql, { ...limited, max_block_size: "80", group_by_overflow_mode: "break" }), "80\t80");
});

test("files that a program left behind are removed at the next start", () => {
	const files = new MemoryFiles();
	const left = "tmp0123456789abcdef0123456789abcdef";
	for (const name of [left, "tmp.txt", "other"]) files.write(name, new Uint8Array(3));
	engineWithUsers({ temporary: { files } });
	assert.deepEqual(files.list(""), ["other", "tmp.txt"]);
});
