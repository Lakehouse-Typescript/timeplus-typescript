import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { JsonFields } from "../../src/server/rest/json-fields.ts";
import { startServer, type TestServer } from "./support.ts";

/** The answers are those of Proton 3.0.33. */
describe("REST interface", () => {
	let server: TestServer;
	const auth = `Basic ${Buffer.from("proton:proton@t+").toString("base64")}`;
	const ask = async (method: string, path: string, body?: unknown): Promise<{ status: number; text: string }> => {
		const answer = await fetch(`http://127.0.0.1:${server.http}/proton/${path}`, {
			method,
			headers: { Authorization: auth, "Accept-Encoding": "identity" },
			...(body !== undefined && { body: typeof body === "string" ? body : JSON.stringify(body) }),
		});
		return { status: answer.status, text: (await answer.text()).replaceAll(/"request_id":"[-\da-f]+"/g, '"request_id":"ID"') };
	};
	const done = { status: 200, text: '{"request_id":"ID"}' };

	before(async () => {
		server = await startServer();
	});
	after(() => server.stop());

	it("makes, fills, reads and drops streams", async () => {
		const stream = {
			name: "r1",
			columns: [
				{ name: "a", type: "int32" },
				{ name: "b", type: "string", default: "x y", comment: "about b" },
				{ name: "c", type: "float64", nullable: true, compression_codec: "ZSTD(3)" },
			],
		};
		assert.deepEqual(await ask("POST", "v1/ddl/streams", stream), done);
		assert.deepEqual(await ask("POST", "v1/ddl/streams", stream), {
			status: 400,
			text: '{"code":57,"error_msg":"Stream \'default.r1\' already exists.","request_id":"ID"}',
		});
		const { data } = JSON.parse((await ask("GET", "v1/ddl/streams/default/r1")).text);
		assert.deepEqual(data[0].columns.slice(0, 3), [
			{ name: "a", nullable: false, type: "int32" },
			{ comment: "about b", default: "x y", name: "b", nullable: false, type: "string" },
			{ codec: "CODEC(ZSTD(3))", name: "c", nullable: true, type: "float64" },
		]);
		assert.equal(data[0].partition_by_expression, "to_YYYYMM(_tp_time)");
		const rows = {
			columns: ["a", "b"],
			data: [
				[1, "one"],
				["2", "two"],
			],
		};
		assert.deepEqual(await ask("POST", "v1/ingest/streams/r1", rows), done);
		const query = "select a, b from table(r1) order by a settings force_backfill_in_order = 0";
		const wait = async (): Promise<string> => {
			for (let i = 0; i < 50; i++) {
				const { text } = await ask("POST", "v1/search?default_format=TSV", { query });
				if (text !== "") return text;
				await new Promise((resolve) => setTimeout(resolve, 100));
			}
			return "";
		};
		assert.equal(await wait(), "1\tone\n2\ttwo\n");
		assert.deepEqual(await ask("DELETE", "v1/ddl/streams/r1"), done);
	});

	it("tells what is wrong with a request", async () => {
		assert.deepEqual(await ask("GET", "nothing"), { status: 404, text: '{"code":78,"error_msg":"Unknown URI","request_id":"ID"}\n' });
		assert.match((await ask("POST", "v1/ddl/streams", { columns: [] })).text, /"error_msg":"Required param 'name' is missing\."/);
		assert.match((await ask("POST", "v1/ddl/streams", { name: 1, columns: [] })).text, /"error_msg":"Invalid type of param 'name'"/);
		assert.match((await ask("POST", "v1/search", { query: "select 1", mode: "x" })).text, /"Invalid 'mode': x, only support/);
	});

	it("tells what a query is about", async () => {
		const query = "select number as n, count() from numbers(3) group by n";
		const { text } = await ask("POST", "v1/sqlanalyzer", { query });
		assert.deepEqual(JSON.parse(text), {
			group_by_columns: ["n"],
			has_aggr: true,
			has_subquery: false,
			has_table_join: false,
			has_union: false,
			is_streaming: false,
			original_query: query,
			query_type: "SELECT",
			required_columns: [{ column: "number", column_type: "uint64", database: "_table_function", is_view: false, table: "numbers" }],
			result_columns: [
				{ column: "n", column_type: "uint64" },
				{ column: "count()", column_type: "uint64" },
			],
			rewritten_query: query,
		});
		// What a view reads itself does not count.
		await ask("POST", "v1/ddl/streams", { name: "read", columns: [{ name: "a", type: "int32" }] });
		await fetch(`http://127.0.0.1:${server.http}/`, {
			method: "POST",
			headers: { Authorization: auth },
			body: "CREATE VIEW reader AS SELECT a, a + 1 AS b FROM read",
		});
		const ofView = JSON.parse((await ask("POST", "v1/sqlanalyzer", { query: "select b from reader" })).text);
		assert.deepEqual(ofView.required_columns, [{ column: "b", column_type: "int64", database: "default", is_view: true, table: "reader" }]);
		const refused = await ask("POST", "v1/sqlanalyzer", { query: "CREATE EXTERNAL TABLE x (a int)" });
		assert.match(
			refused.text,
			/^\{"code":36,"error_msg":"Code: 36\. DB::Exception: SETTINGS is required in CREATE EXTERNAL TABLE\. \(BAD_ARGUMENTS\)/,
		);
	});

	it("counts what each part of a running query does", async () => {
		assert.match((await ask("POST", "v1/pipeline_metrics", { query_id: "none" })).text, /"error_msg":"Query Not Found"/);
		await ask("POST", "v1/ddl/streams", { name: "counted", columns: [{ name: "a", type: "int32" }] });
		await ask("POST", "v1/ingest/streams/counted?mode=sync", { columns: ["a"], data: [[1], [2], [3]] });
		const stop = new AbortController();
		const answer = await fetch(`http://127.0.0.1:${server.http}/?query_id=counting`, {
			method: "POST",
			headers: { Authorization: auth },
			body: "select a from counted where a > 1 settings seek_to = 'earliest'",
			signal: stop.signal,
		});
		await answer.body!.getReader().read();
		const { nodes, edges } = JSON.parse((await ask("POST", "v1/pipeline_metrics", { query_id: "counting" })).text);
		stop.abort();
		assert.deepEqual([nodes[0].name, nodes[0].status, nodes[0].metric.processed_rows], ["StreamingStoreSource", "Ready", 3]);
		assert.equal(edges.length, nodes.length - 1);
	});

	it("finds the fields of a payload without reading them", () => {
		const read = (text: string) =>
			Object.fromEntries([...new JsonFields(Buffer.from(text)).read()].map(([name, value]) => [name, Buffer.from(value).toString()]));
		assert.deepEqual(read(' {"a": [1, {"b": "]\\""}], "c" : "x"}'), { a: '[1, {"b": "]\\""}]', c: '"x"' });
		assert.throws(() => read("{"), /JSON: unexpected end of data\./);
		assert.throws(() => read("hello"), /JSON: unexpected char h, expected one of/);
	});
});
