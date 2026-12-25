import assert from "node:assert/strict";
import { test } from "node:test";
import { LocalEngine } from "../../src/engine.ts";
import { QueryContext, Session } from "../../src/interpreter/context.ts";
import { executeQuery } from "../../src/interpreter/execute.ts";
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

const groups = (count: number): string => `SELECT count() FROM (SELECT number, count() FROM numbers(${count}) GROUP BY number)`;
const decision = " OvercommitTracker decision: Query was selected to stop by OvercommitTracker";

test("queries that need more than max_memory_usage_for_user", async () => {
	const limit = { max_memory_usage_for_user: "5000000" };
	const refused = (more: string) =>
		new RegExp(`^Code: 241\\. .*User memory limit exceeded: would use .*, maximum: 4\\.77 MiB\\.${more}: While executing`);
	assert.match(await run(groups(300_000), limit), refused(decision));
	assert.match(await run(groups(300_000), { ...limit, memory_overcommit_ratio_denominator: "0" }), refused(""));
	assert.match(await run(groups(300_000), { ...limit, max_memory_usage: "3000000" }), /Query memory limit exceeded/);
	assert.match(
		await run("SELECT length(repeat('x', number + 900000)) FROM numbers(9)", limit),
		new RegExp(`${decision}: while executing 'FUNCTION repeat`),
	);
	assert.equal(await run("SELECT sum(number) FROM numbers(1000000)", limit), "499999500000");
});

test("queries that need more than the server allows", async () => {
	const memoryLimits = { total: 5_000_000, query: 0, merges: 0 };
	const engine = new LocalEngine({ memoryLimits });
	const ask = async (sql: string, settings: Readonly<Record<string, string>> = {}): Promise<void> => {
		const context = new QueryContext(new Session(engine, ""));
		for (const [name, value] of Object.entries(settings)) context.settings.set(name, value);
		const { rows } = await executeQuery(sql, context);
		for await (const _ of rows!);
		context.finish();
	};
	const refused = (more: string) => ({
		message: new RegExp(`^\\(total\\) memory limit exceeded: would use .*, current RSS: .* MiB, maximum: 4\\.77 MiB\\.${more}`),
	});
	await assert.rejects(ask(groups(300_000)), refused(decision));
	await assert.rejects(ask(groups(300_000), { memory_overcommit_ratio_denominator_for_user: "0" }), refused(": While"));
	await ask(groups(30_000));
	Object.assign(memoryLimits, { total: 0, query: 5_000_000 });
	await assert.rejects(ask(groups(300_000)), { message: /^Query memory limit exceeded: .*maximum: 4\.77 MiB/ });
	await ask(groups(300_000), { max_memory_usage: "100000000" });
});

test("the query that takes most of the memory of a user has to stop", async () => {
	const engine = new LocalEngine();
	const start = async (count: number, user: string) => {
		const context = new QueryContext(new Session(engine, user));
		context.settings.set("max_memory_usage_for_user", "17500000");
		context.settings.set("max_block_size", "1000");
		const { rows } = await executeQuery(`SELECT number, count() FROM numbers(${count}) GROUP BY number`, context);
		const all = rows![Symbol.asyncIterator]();
		return { first: await all.next(), next: () => all.next() };
	};
	const large = await start(240_000, "a");
	const ofOther = await start(30_000, "b");
	const small = await start(30_000, "a");
	assert.equal((await small.next()).done, false);
	assert.equal((await ofOther.next()).done, false);
	await assert.rejects(large.next(), { message: new RegExp(decision) });
	assert.equal((await start(30_000, "a")).first.done, false);
});
