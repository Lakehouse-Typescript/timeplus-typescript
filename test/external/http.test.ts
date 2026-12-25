import assert from "node:assert/strict";
import { test } from "node:test";
import { TestClient } from "../system/support.ts";

interface Asked {
	readonly line: string;
	readonly type: string | null;
	readonly headers: Headers;
	readonly body: string;
}

/** A server that takes everything, or answers as its paths say. */
class FakeWeb {
	readonly asked: Asked[] = [];
	answer = (_path: string): Response => new Response("ok");

	readonly fetch = (async (input: string | URL | Request, init?: RequestInit) => {
		const request = new Request(input as string, { ...init, duplex: "half" } as RequestInit);
		const { pathname, search } = new URL(request.url);
		const { headers, method } = request;
		// What was sent as bytes gets no type of its own.
		const type = new Headers(init?.headers).get("Content-Type");
		this.asked.push({ line: `${method} ${pathname}${search}`, type, headers, body: await request.text() });
		return this.answer(pathname);
	}) as typeof fetch;

	bodies(): string[] {
		return this.asked.splice(0).map(({ body }) => body);
	}
}

const pair = "INSERT INTO t (a, b) VALUES (1, 'x'), (2, 'y')";
const create = (settings: string, columns = "a int, b string"): string =>
	`CREATE EXTERNAL STREAM t (${columns}) SETTINGS type = 'http', ${settings}`;

function start(): { web: FakeWeb; client: TestClient } {
	const web = new FakeWeb();
	return { web, client: new TestClient({ web: { fetch: web.fetch } }) };
}

test("sends the rows of a query in one request", async () => {
	const { web, client } = start();
	const settings =
		"url = 'http://u:p@web.test/a?b=c', http_header_X_a_b = '1', http_header_user_agent = 'me', write_method = 'put', compression_method = 'zstd'";
	assert.equal(await client.run(create(settings), pair), "");
	const [{ line, type, headers }] = web.asked.splice(0) as [Asked];
	assert.deepEqual([line, type], ["PUT /a?b=c", "application/x-ndjson; charset=UTF-8"]);
	const names = ["X-a-b", "User-Agent", "Authorization", "Content-Encoding"];
	assert.deepEqual(
		names.map((name) => headers.get(name)),
		["1", "me", "Basic dTpw", "zstd"],
	);
	await client.run("DROP STREAM t", create("url = 'http://web.test', use_chunked_encoding = false"));
	await client.run("INSERT INTO t SELECT number, 'x' FROM numbers(3) SETTINGS max_block_size = 1");
	assert.deepEqual(
		web.asked.splice(0).map(({ line, type, body }) => [line, type, body]),
		[["POST /", null, '{"a":0,"b":"x"}\n{"a":1,"b":"x"}\n{"a":2,"b":"x"}\n']],
	);
	await client.run("INSERT INTO t SELECT number, 'x' FROM numbers(0)");
	assert.deepEqual(web.bodies(), []);
});

test("begins another request at the limits", async () => {
	const { web, client } = start();
	await client.run(create("url = 'http://web.test/', data_format = 'CSV'"));
	const insert = "INSERT INTO t SELECT number, 'x' FROM numbers(6) SETTINGS max_block_size";
	await client.run(`${insert} = 6, max_insert_block_size = 4`);
	assert.deepEqual(web.bodies(), ['0,"x"\n1,"x"\n2,"x"\n3,"x"\n', '4,"x"\n5,"x"\n']);
	await client.run(`${insert} = 6, max_insert_block_bytes = 10`);
	assert.deepEqual(web.bodies(), ['0,"x"\n1,"x"\n', '2,"x"\n3,"x"\n', '4,"x"\n5,"x"\n']);
	const template =
		"url = 'http://web.test/', data_format = 'Template', format_template_resultset_format = '{\"rows\":[$" +
		"{data}]}', format_template_row_format = '$" +
		"{a:JSON}', format_template_rows_between_delimiter = ','";
	await client.run("DROP STREAM t", create(template), `${insert} = 2`);
	assert.deepEqual(web.bodies(), ['{"rows":[0,1]}', '{"rows":[2,3]}', '{"rows":[4,5]}']);
});

test("tells what went wrong", async () => {
	const { web, client } = start();
	const cases: Readonly<Record<string, string>> = {
		"url = ''": "Code: 471. DB::Exception: Settings `url` and `write_url` cannot be both empty. (INVALID_SETTING_VALUE)",
		"url = 'http://web.test/a b'": "Poco::Exception. Code: 1000, e.code() = 0, Bad URI syntax: URI contains invalid characters",
		"url = 'http://web.test', http_header_X = 1":
			"Code: 471. DB::Exception: The value of http_header_X must be a string, but got uint64. (INVALID_SETTING_VALUE)",
		"url = 'http://web.test', username = 'u', http_header_Authorization = 'x'":
			"Code: 471. DB::Exception: Settings conflict: username and http_header_Authorization are both set. (INVALID_SETTING_VALUE)",
	};
	for (const [settings, error] of Object.entries(cases)) assert.equal(await client.run(create(settings)), error);
	await client.run(create("url = 'http://web.test/i/_bulk', data_format = 'OpenSearch'"));
	const failed = { _index: "i", status: 400, error: { type: "mapper" } };
	web.answer = () => Response.json({ errors: true, items: [{ create: { status: 201 } }, { create: failed }] });
	const bulk = `Code: 2669. DB::Exception: Bulk ingestion returned errors: ${JSON.stringify(failed)}. (OPENSEARCH_ERROR)`;
	assert.equal(await client.run(pair), bulk);
	web.answer = () => new Response("busy", { status: 503, statusText: "Service Unavailable" });
	assert.equal(
		await client.run(pair),
		"Code: 86. DB::HTTPException: Received error from remote server /i/_bulk. HTTP status code: 503 'Service Unavailable', body length: 4 bytes, body: 'busy'. (RECEIVED_ERROR_FROM_REMOTE_IO_SERVER)",
	);
	assert.match(await client.run("SELECT * FROM t"), /Reading from HTTP external stream is not implemented yet/);
});
