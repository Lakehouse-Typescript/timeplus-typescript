import assert from "node:assert/strict";
import { test } from "node:test";
import { stringToBytes } from "../../src/common/bstr.ts";
import { TestClient } from "../system/support.ts";

/** Answers with one more column each time. */
class ChangingWeb {
	readonly asked: string[] = [];
	columns = 1;
	lastModified: string | undefined;

	readonly fetch = async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
		const method = init.method ?? "GET";
		this.asked.push(`${method} ${new URL(String(input)).pathname}`);
		const headers = new Headers(this.lastModified === undefined ? [] : [["Last-Modified", this.lastModified]]);
		if (method === "HEAD") return new Response(null, { headers });
		return new Response(stringToBytes(`${Array.from({ length: this.columns++ }, (_, i) => i).join(",")}\n`), { headers });
	};
}

test("columns of an address are looked for again unless the server says that nothing has changed", async () => {
	const web = new ChangingWeb();
	const client = new TestClient({ web: { fetch: web.fetch } });
	const count = async (settings = "max_threads = 1"): Promise<number> =>
		(await client.run(`DESCRIBE url('http://web.test/a', 'CSV') SETTINGS ${settings}`)).split("\n").length;
	assert.deepEqual([await count(), await count()], [1, 2]);
	assert.equal(await count("schema_inference_cache_require_modification_time_for_url = 0"), 1);
	web.lastModified = "Tue, 01 Jan 2019 00:00:00 GMT";
	assert.equal(await count(), 1);
	assert.equal(await count("schema_inference_use_cache_for_url = 0"), 3);
	web.lastModified = "Fri, 01 Jan 2100 00:00:00 GMT";
	assert.deepEqual([await count(), await count()], [4, 5]);
	const [get, head] = ["GET /a", "HEAD /a"];
	assert.deepEqual(web.asked, [get, head, get, head, head, get, head, get, head, get]);
	assert.equal(await client.run("SELECT storage, source, format FROM system.schema_inference_cache"), "URL\thttp://web.test/a\tCSV");
});

test("columns of files, and the settings they depend on", async () => {
	const client = new TestClient();
	const { files } = client.engine.userFiles;
	const write = (name: string, text: string): void => {
		files.write(`user_files/${name}`, stringToBytes(text));
	};
	write("a.values", "(1, 'a'), (2, NULL);(1)");
	write("a.json", '{"a":1}\n');
	assert.equal(
		await client.run("SELECT * FROM file('a.values', 'Values') WHERE c1 = 2 LIMIT 1", "DESCRIBE file('a.values', 'Values')"),
		"c1\tnullable(int64)\t\t\t\t\t\nc2\tnullable(string)",
	);
	await client.run(
		"DESCRIBE file('a.json', 'JSONEachRow')",
		"DESCRIBE file('a.json', 'JSONEachRow') SETTINGS input_format_try_infer_integers = 0",
	);
	const common = "try_infer_dates=true, try_infer_datetimes=true, max_rows_to_read_for_schema_inference=25000";
	const json =
		"try_infer_numbers_from_strings=false, read_bools_as_numbers=true, read_bools_as_strings=true, read_objects_as_strings=true, " +
		"read_numbers_as_strings=true, read_arrays_as_strings=true, try_infer_objects_as_tuples=true, infer_incomplete_types_as_strings=true, " +
		"use_string_type_for_ambiguous_paths_in_named_tuples_inference_from_objects=false";
	assert.deepEqual((await client.run("SELECT format, additional_format_info, schema FROM system.schema_inference_cache")).split("\n"), [
		`Values\tschema_inference_hints=, try_infer_integers=true, ${common}\tc1 nullable(int64), c2 nullable(string)`,
		`JSONEachRow\tschema_inference_hints=, try_infer_integers=true, ${common}, ${json}\ta nullable(int64)`,
		`JSONEachRow\tschema_inference_hints=, try_infer_integers=false, ${common}, ${json}\ta nullable(float64)`,
	]);
});
