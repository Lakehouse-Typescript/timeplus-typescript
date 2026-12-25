import assert from "node:assert/strict";
import { test } from "node:test";
import { run } from "./support.ts";

// Which of these queries fail comes from Proton 3.0.33.

test("queries that need more than max_memory_usage", async () => {
	const settings = { max_memory_usage: "5000000" };
	for (const sql of [
		"SELECT length(group_array(number)) FROM numbers(700000)",
		"SELECT count() FROM (SELECT number, count() FROM numbers(300000) GROUP BY number)",
		"SELECT max(number) FROM (SELECT number FROM numbers(900000) ORDER BY number + 1 LIMIT 800000)",
		"SELECT count() FROM (SELECT DISTINCT number FROM numbers(300000))",
		"SELECT count() FROM numbers(10) AS a JOIN numbers(300000) AS b USING number",
	]) {
		assert.match(await run(sql, settings), /^Code: 241\. .*Query memory limit exceeded: would use .* MiB .*maximum: 4\.77 MiB/, sql);
	}
	assert.equal(await run("SELECT sum(number) FROM numbers(1000000)", settings), "499999500000");
	assert.equal(await run("SELECT max(length(range(number))) FROM numbers(1000)", { max_memory_usage: "1" }), "999");
});
