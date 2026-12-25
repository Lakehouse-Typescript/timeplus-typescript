import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { type IncomingMessage, request } from "node:http";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { gunzipSync, gzipSync } from "node:zlib";
import { newDecompressor } from "../../src/common/compression/index.ts";
import { garbageCollector } from "../../src/server/heap-watch.ts";
import { startServer, type TestServer, talk } from "./support.ts";

/** The answers are those of Proton 3.0.33, with the names of the fields in their order. */
describe("HTTP interface", () => {
	let server: TestServer;
	const auth = `Basic ${Buffer.from("proton:proton@t+").toString("base64")}`;
	const ask = (body: string | Uint8Array, query = "", headers: Record<string, string> = {}, port = server.http) =>
		fetch(`http://127.0.0.1:${port}/${query}`, { method: "POST", body: body as string, headers: { Authorization: auth, ...headers } });
	const text = async (body: string, query = "", headers: Record<string, string> = {}) => (await ask(body, query, headers)).text();

	before(async () => {
		server = await startServer({ display_name: "proton" });
	});
	after(() => server.stop());

	it("sends the header fields of Proton in their order", async () => {
		const answer = await talk(server.http, `GET /?query=select%201&query_id=q1 HTTP/1.1\r\nHost: x\r\nAuthorization: ${auth}\r\n\r\n`);
		assert.equal(
			answer.replace(/^Date: .*\r$/m, "Date: D\r"),
			[
				"HTTP/1.1 200 OK",
				"Date: D",
				"Connection: Keep-Alive",
				"Content-Type: text/tab-separated-values; charset=UTF-8",
				"x-timeplus-server-display-name: proton",
				"Transfer-Encoding: chunked",
				"x-timeplus-query-id: q1",
				"x-timeplus-format: TabSeparated",
				"x-timeplus-timezone: Etc/UTC",
				"Keep-Alive: timeout=60, max=99",
				'x-timeplus-summary: {"read_rows":"0","read_bytes":"0","written_rows":"0","written_bytes":"0","total_rows_to_read":"0"}',
				"",
				"1",
				"1",
				"1",
				"\n",
				"0",
				"\r\n",
			].join("\r\n"),
		);
	});

	it("tells in the summary how many rows a query was going to read", async () => {
		const total = async (sql: string): Promise<number> => {
			const { headers } = await ask(sql, "?wait_end_of_query=1&send_progress_in_http_headers=1");
			return Number(JSON.parse(headers.get("x-timeplus-summary")!).total_rows_to_read);
		};
		assert.equal(await total("select max(number) from numbers(100000)"), 100000);
		assert.equal(await total("select number from numbers(100000) limit 5"), 5);
		assert.equal(await total("select number from numbers(100) where number between 5 and 9"), 5);
		assert.equal(await total("select number from system.numbers limit 3"), 3);
	});

	it("names the step that writes when a value cannot be written", async () => {
		const answer = (format: string, query = "") => text(`select cast(materialize(300), 'enum8(\\'a\\' = 1)') as x format ${format}`, query);
		const error = (step: string) => `DB::Exception: Unexpected value 44 in enum: While executing ${step}. (UNKNOWN_ELEMENT_OF_ENUM)`;
		for (const [format, query, step] of [
			["TSV", "", "ParallelFormattingOutputFormat"],
			["JSONEachRow", "", "ParallelFormattingOutputFormat"],
			["JSONEachRow", "?output_format_json_array_of_rows=1", "JSONEachRowRowOutputFormat"],
			["TSV", "?output_format_parallel_formatting=0", "TabSeparatedRowOutputFormat"],
			["JSONColumns", "", "JSONColumnsBlockOutputFormat"],
		] as const) {
			const all = await answer(format, query);
			assert.ok(all.includes(error(step)), all);
		}
	});

	it("refuses what is no request as soon as that is clear", async () => {
		const refusal = "HTTP/1.1 400 Bad Request\r\nConnection: Close\r\n\r\n";
		assert.equal(await talk(server.http, "\0\rproton client\x03\0\xa9\xa9\x03\x07default"), refusal);
		assert.equal(await talk(server.http, "X".repeat(33)), refusal);
		assert.equal(await talk(server.http, "HELLO\r\n\r\n"), "");
		assert.match(await talk(server.http, "\r\nGET\r\n/proton/ping\r\nHTTP/1.1\r\nHost: x\r\n\r\n"), /^HTTP\/1.1 200 OK\r\n/);
	});

	it("tells errors with a status", async () => {
		const unknown = await ask("select nope");
		assert.equal(unknown.status, 404);
		assert.equal(unknown.headers.get("x-timeplus-exception-code"), "47");
		assert.match(await unknown.text(), /^Code: 47\. DB::Exception: .*\(UNKNOWN_IDENTIFIER\) \(version 3\.0\.33\)\n$/s);
		assert.equal((await ask("selec")).status, 400);
		const refused = await fetch(`http://127.0.0.1:${server.http}/?query=select%201&user=nobody`);
		assert.equal(refused.status, 403);
		assert.equal(
			await refused.text(),
			"Code: 516. DB::Exception: nobody: Authentication failed: password is incorrect or there is no user with such name. (AUTHENTICATION_FAILED) (version 3.0.33)\n",
		);
	});
	it("says which column of an INSERT … SELECT is wrong", async () => {
		await text("CREATE STREAM srv_wrong (val int64) ENGINE = Memory");
		assert.match(
			await text("INSERT INTO srv_wrong SELECT NULL AS src SETTINGS insert_null_as_default = 0"),
			/Cannot convert NULL to a non-nullable type: while converting source column src to destination column val\. \(CANNOT_CONVERT_TYPE\)/,
		);
	});

	it("warns of settings that do nothing", async () => {
		assert.equal(await text("SELECT count() FROM system.warnings"), "0\n");
		assert.equal(await text("SELECT count() FROM system.warnings", "?multiple_joins_rewriter_version=42"), "1\n");
	});

	it("takes data and parameters", async () => {
		assert.equal(await text("create stream t (a int, b string) engine = Memory"), "");
		assert.equal(await text("1\tx\n2\ty\n", "?query=insert%20into%20t%20(a,b)%20format%20TSV"), "");
		assert.equal(await text('insert into t (a, b) format JSONEachRow {"a": 3, "b": "z"}'), "");
		assert.equal(await text("select b from t where a = {n:int}", "?param_n=2"), "y\n");
		const packed = await ask(gzipSync("select count() from t"), "", { "Content-Encoding": "gzip" });
		assert.equal(await packed.text(), "3\n");
	});

	it("does not write for GET", async () => {
		const answer = await fetch(`http://127.0.0.1:${server.http}/?query=create%20stream%20x%20(a%20int)`, {
			headers: { Authorization: auth },
		});
		assert.equal(answer.status, 500);
		assert.equal(
			await answer.text(),
			"Code: 164. DB::Exception: proton: Cannot execute query in readonly mode. For queries over HTTP, method GET implies readonly. You should use method POST for modifying queries. (READONLY) (version 3.0.33)\n",
		);
	});

	it("keeps sessions", async () => {
		assert.match(await text("commit"), /^Code: 649\. .*Transaction Control Language queries are allowed only inside session/);
		assert.match(await text("commit", "?session_id=t"), /^Code: 649\. .*There is no current transaction/);
		assert.match(await text("begin transaction", "?session_id=t"), /^Code: 48\. .*Transactions are not supported/);
		assert.match(await text("set max_threads = 3"), /^Code: 113\. .*There is no session or session context has expired/);
		assert.equal(await text("set max_threads = 3", "?session_id=s"), "");
		assert.equal(await text("select value from system.settings where name = 'max_threads'", "?session_id=s"), "3\n");
		assert.match(await text("select 1", "?session_id=other&session_check=1"), /^Code: 372\. DB::Exception: Session other not found\./);
	});

	it("reads tables from forms", async () => {
		const form = new FormData();
		form.append("query", "select sum(a) from data");
		form.append("data_structure", "a int32, b string");
		form.append("data", new Blob(["1\tx\n2\ty\n"]), "data.tsv");
		const answer = await fetch(`http://127.0.0.1:${server.http}/`, { method: "POST", body: form });
		assert.equal(await answer.text(), "3\n");
	});

	it("compresses when it is asked to", async () => {
		const head = `POST /?enable_http_compression=1 HTTP/1.0\r\nAuthorization: ${auth}\r\nAccept-Encoding: gzip\r\nContent-Length: 8\r\n\r\nselect 7`;
		const answer = await talk(server.http, head);
		assert.match(answer, /\r\nContent-Encoding: gzip\r\n/);
		assert.equal(gunzipSync(Buffer.from(answer.slice(answer.indexOf("\r\n\r\n") + 4), "latin1")).toString(), "7\n");
	});

	const encodings = ["gzip", "deflate", "br", "zstd", "lz4"] as const;
	const askCompressed = (sql: string, encoding: string, query = ""): Promise<IncomingMessage> =>
		new Promise((done, failed) => {
			const headers = { Authorization: auth, "Accept-Encoding": encoding };
			const url = `http://127.0.0.1:${server.http}/?enable_http_compression=1${query}`;
			request(url, { method: "POST", headers }, done).on("error", failed).end(sql);
		});

	it("compresses results of many small blocks and errors behind them", async () => {
		const sql = "select number, throw_if(number = 90000, 'enough') from numbers(100000) where number % 50 = 0";
		const settings = "&max_block_size=1000&http_write_exception_in_output_format=0";
		const plain = await text(sql, `?${settings}`);
		assert.match(plain, /^0\t0\n50\t0\n.*Code: 395\. DB::Exception: enough/s);
		for (const encoding of encodings) {
			const unpack = newDecompressor(encoding);
			let answer = "";
			for await (const bytes of await askCompressed(sql, encoding, settings)) answer += Buffer.from(unpack.push(bytes)).toString();
			assert.equal(answer, plain, encoding);
		}
	});

	it("does not hold back compressed rows of streaming queries", async () => {
		assert.equal(await text("create stream live (a int)"), "");
		const answers = encodings.map((encoding) => askCompressed("select a from live", encoding));
		const { queries } = server.server.engine;
		for (let i = 0; i < 100 && queries.size < encodings.length; i++) await new Promise((done) => setTimeout(done, 20));
		await new Promise((done) => setTimeout(done, 100));
		await text("insert into live (a) values (5)");
		for (const [i, answer] of (await Promise.all(answers)).entries()) {
			const unpack = newDecompressor(encodings[i]!);
			let row = "";
			for await (const bytes of answer) {
				row += Buffer.from(unpack.push(bytes)).toString();
				if (row !== "") break;
			}
			assert.equal(row, "5", encodings[i]);
		}
	});

	it("sends rows of streaming queries as they come", async () => {
		assert.equal(await text("create stream s (a int)"), "");
		const stop = new AbortController();
		const rows = (async () => {
			const answer = await fetch(`http://127.0.0.1:${server.http}/`, {
				method: "POST",
				body: "select a from s",
				headers: { Authorization: auth },
				signal: stop.signal,
			});
			return Buffer.from((await answer.body!.getReader().read()).value!).toString();
		})();
		const { queries } = server.server.engine;
		const until = async (isDone: () => boolean): Promise<void> => {
			for (let i = 0; i < 100 && !isDone(); i++) await new Promise((done) => setTimeout(done, 20));
			assert.ok(isDone());
		};
		await until(() => queries.size > 0);
		await new Promise((done) => setTimeout(done, 100));
		await text("insert into s (a) values (5)");
		assert.equal(await rows, "5");
		stop.abort();
		await until(() => queries.size === 0);
	});

	it("tells of a query that does not end before it has rows", async () => {
		assert.equal(await text("create stream silent (i int32, s string)"), "");
		const starts = {
			"select i, s from silent format TabSeparatedWithNamesAndTypes": "i\ts\nint32\tstring\n",
			"select distinct i from silent format CSVWithNames": '"i"\n',
			"select i from silent limit 1 by i format RowBinaryWithNames": "\x01\x01i",
			"select i from silent format Native": "\x01\x00\x01i\x05int32",
		};
		for (const [query, start] of Object.entries(starts)) {
			const stop = new AbortController();
			const { status, body } = await fetch(`http://127.0.0.1:${server.http}/`, {
				method: "POST",
				body: query,
				headers: { Authorization: auth },
				signal: stop.signal,
			});
			const first = await body!.getReader().read();
			assert.deepEqual([status, Buffer.from(first.value!).toString("latin1")], [200, start]);
			stop.abort();
		}
	});

	it("answers a request that came in time while the server was busy", async () => {
		const busy = await startServer({ keep_alive_timeout: "0.2" });
		try {
			const socket = connect(busy.http, "127.0.0.1");
			await once(socket, "connect");
			await new Promise((done) => setTimeout(done, 100));
			// After this the timers run before the socket is read.
			await new Promise<void>((done) => {
				setImmediate(() => {
					socket.write(`GET /?query=select%201 HTTP/1.1\r\nHost: x\r\nAuthorization: ${auth}\r\n\r\n`);
					for (const end = performance.now() + 200; performance.now() < end; );
					done();
				});
			});
			const [answer] = await Promise.race([once(socket, "data"), once(socket, "close")]);
			assert.match(String(answer), /^HTTP\/1\.1 200 OK/);
			socket.destroy();
		} finally {
			await busy.stop();
		}
	});

	it("sends empty blocks in Native while nothing happens, until the time is over", async () => {
		assert.equal(await text("create stream quiet (i int32)"), "");
		const answer = await (await ask("select i from quiet format Native", "?max_execution_time=1")).arrayBuffer();
		const parts = Buffer.from(answer).toString("latin1").split("\x01\0\x01i\x05int32");
		assert.ok(parts.length > 5 && parts.length < 13, `${parts.length} parts`);
		assert.equal(parts.slice(0, -1).join(""), "");
		assert.match(
			parts.at(-1)!,
			/^Code: 159\. DB::Exception: Timeout exceeded: elapsed 1\.\d+ seconds, maximum: 1: While executing StreamingStoreSource\. \(TIMEOUT_EXCEEDED\)/,
		);
	});

	it("keeps a large answer in a file until its query ends", async () => {
		const folder = mkdtempSync(join(tmpdir(), "large-answers-"));
		const own = await startServer({ tmp_path: join(folder, "tmp") });
		const query = "select number, repeat('x', 1000), throw_if(number = {bad:uint64}) from numbers(30000)";
		const answers = await Promise.all(
			[30000, 29999].map((bad) =>
				fetch(`http://localhost:${own.http}/?wait_end_of_query=1&max_block_size=1000&param_bad=${bad}`, {
					method: "POST",
					headers: { authorization: `Basic ${btoa("proton:proton@t+")}` },
					body: query,
				}),
			),
		);
		const texts = await Promise.all(answers.map((answer) => answer.text()));
		const left = readdirSync(join(folder, "tmp"));
		await own.stop();
		rmSync(folder, { recursive: true });
		assert.deepEqual(
			answers.map(({ status }) => status),
			[200, 500],
		);
		const rows = Array.from({ length: 30000 }, (_, i) => `${i}\t${"x".repeat(1000)}\t0\n`).join("");
		assert.ok(texts[0] === rows, `${texts[0]!.length} bytes`);
		assert.match(texts[1]!, /^Code: 395\. DB::Exception: /);
		assert.deepEqual(left, []);
	});

	it("lets users use their databases only", async () => {
		assert.equal(await text("create database d"), "");
		const refused = await fetch(`http://127.0.0.1:${server.http}/`, { method: "POST", body: "create stream d.x (a int)" });
		assert.equal(
			await refused.text(),
			"Code: 497. DB::Exception: default: Not enough privileges. To execute this query it's necessary to have grant CREATE TABLE ON d.x. (ACCESS_DENIED) (version 3.0.33)\n",
		);
	});

	it("lets go of a query and its memory while the connection waits for the next one", async () => {
		const client = connect(server.http, "127.0.0.1");
		let answer = "";
		client.on("data", (bytes) => (answer += bytes));
		const send = (sql: string): void =>
			void client.write(`POST / HTTP/1.1\r\nAuthorization: ${auth}\r\nContent-Length: ${sql.length}\r\n\r\n${sql}`);
		const { queries } = server.server.engine;
		const find = (): WeakRef<object> | undefined => {
			const query = [...queries.values()].find(({ text }) => text.includes("srv_last"));
			return query && new WeakRef(query);
		};
		send("SELECT sleep(0.5) AS srv_last");
		let query: WeakRef<object> | undefined;
		while (!(query = find())) await new Promise((done) => setTimeout(done, 10));
		while (!answer.endsWith("\r\n0\r\n\r\n")) await once(client, "data");
		await new Promise((done) => setTimeout(done, 50));
		garbageCollector()();
		assert.ok(query.deref() === undefined);
		send("SELECT 'next'");
		while (!answer.includes("next")) await once(client, "data");
		client.destroy();
	});
});
