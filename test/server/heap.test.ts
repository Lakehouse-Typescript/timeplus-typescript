import assert from "node:assert/strict";
import { test } from "node:test";
import { startProcess } from "./support.ts";

const headers = { authorization: `Basic ${btoa("proton:proton@t+")}` };

test("only the largest query ends when objects take almost all memory of Node.js", { timeout: 120_000 }, async (t) => {
	const server = await startProcess(["--max-old-space-size=300"]);
	t.after(() => server.stop());
	const send = (body: string, signal?: AbortSignal): Promise<Response> =>
		fetch(`http://127.0.0.1:${server.http}/?max_threads=1`, { method: "POST", body, headers, ...(signal && { signal }) });
	const ask = async (sql: string): Promise<string> => {
		const answer = await send(sql);
		const text = await answer.text();
		assert.equal(answer.status, 200, text);
		return text.trim();
	};

	await ask("CREATE STREAM seen (n uint32)");
	await ask("CREATE STREAM kept (n uint32)");
	await ask("CREATE MATERIALIZED VIEW keeps INTO kept AS SELECT n FROM seen");
	const live = new AbortController();
	let shown = "";
	const reader = (async () => {
		// The answer begins with the first row.
		const { body } = await send("SELECT n FROM seen SETTINGS seek_to = 'earliest'", live.signal);
		for await (const text of body!.pipeThrough(new TextDecoderStream())) shown += text;
	})().catch(() => {});

	let isOver = false;
	let rows = 0;
	const writer = (async () => {
		for (; !isOver; rows++) await ask(`INSERT INTO seen (n) VALUES (${rows})`);
	})();
	const small = ask(
		"SELECT count(), sum(sleep_each_row(0.001)) FROM (SELECT group_array(number) FROM numbers(30000) GROUP BY number % 3000)",
	);
	const large = await send(
		"SELECT number % 1000000 AS k, group_uniq_array(to_string(number)) FROM numbers(10000000) GROUP BY k FORMAT Null",
	);
	const error = await large.text();
	// What the large query has left behind is no reason to end others.
	const next = Array.from({ length: 3 }, () => ask("SELECT length(group_uniq_array(to_string(number))) FROM numbers(200000)"));
	assert.deepEqual(await Promise.all(next), ["200000", "200000", "200000"]);
	isOver = true;
	await writer;

	assert.deepEqual([large.status, large.headers.get("x-timeplus-exception-code")], [500, "241"], error);
	assert.match(
		error,
		/^Code: 241\. DB::Exception: \(total\) memory limit exceeded: would use .* MiB .*OvercommitTracker decision: Query was selected/,
	);
	assert.equal(await small, "3000\t0");
	const all = Array.from({ length: rows }, (_, i) => String(i));
	while (shown.split("\n").length < rows || Number(await ask("SELECT count() FROM table(kept)")) < rows) {
		await new Promise((done) => setTimeout(done, 50));
	}
	live.abort();
	await reader;
	assert.deepEqual(shown.trimEnd().split("\n"), all);
	assert.deepEqual((await ask("SELECT n FROM table(kept) ORDER BY n")).split("\n"), all);
	assert.equal(server.child.exitCode, null);
});
