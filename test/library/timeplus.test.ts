import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, test } from "node:test";
import { Timeplus, TimeplusError } from "../../src/node.ts";

const wait = (milliseconds: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, milliseconds));

/** Runs a test on a database of its own. */
async function withDatabase(run: (db: Timeplus) => Promise<void>, options = {}): Promise<void> {
	const db = await Timeplus.open(options);
	try {
		await run(db);
	} finally {
		await db.close();
	}
}

const failure = (code: string, message: RegExp) => (error: unknown) => {
	assert.ok(error instanceof TimeplusError, String(error));
	// A cause would print the same text and stack twice.
	assert.equal(error.cause, undefined);
	assert.equal(error.codeName, code);
	assert.match(error.message, message);
	return true;
};

describe("library", () => {
	test("rows that are inserted are there for the next query", () =>
		withDatabase(async (db) => {
			await db.exec("CREATE STREAM orders (id int32, customer string DEFAULT 'nobody', amount decimal(10, 2)); -- a; b\n SELECT 1;");
			await db.insert("orders", [
				{ id: 1, customer: "Zoë", amount: "12.50" },
				{ id: 2, amount: 3 },
			]);
			await db.insert("orders", [[3, "x"]], { columns: ["id", "customer"] });
			const { columns, rows } = await db.query("SELECT id, customer, amount FROM table(orders) ORDER BY id");
			assert.deepEqual(columns, [
				{ name: "id", type: "int32" },
				{ name: "customer", type: "string" },
				{ name: "amount", type: "decimal(10, 2)" },
			]);
			assert.deepEqual(rows, [
				{ id: 1, customer: "Zoë", amount: "12.5" },
				{ id: 2, customer: "nobody", amount: "3" },
				{ id: 3, customer: "x", amount: "0" },
			]);
		}));

	test("a stream gives what comes after it was started, until the loop is left", () =>
		withDatabase(async (db) => {
			await db.exec("CREATE STREAM events (id int32)");
			await db.insert("events", [{ id: 0 }]);
			const stream = await db.stream<{ id: number }>("SELECT id FROM events");
			assert.deepEqual(stream.columns, [{ name: "id", type: "int32" }]);
			await db.insert("events", [{ id: 1 }, { id: 2 }]);
			const seen: number[] = [];
			for await (const { id } of stream) {
				seen.push(id);
				if (seen.length === 2) void db.insert("events", [{ id: 3 }]);
				if (seen.length === 3) break;
			}
			assert.deepEqual(seen, [1, 2, 3]);
			const { rows } = await db.query("SELECT count() AS n FROM system.processes", {}, { values: { int64: "number" } });
			assert.deepEqual(rows, [{ n: 1 }]);
		}));

	test("streams end with a signal, with close() and with the database", () =>
		withDatabase(async (db) => {
			await db.exec("CREATE STREAM events (id int32)");
			const controller = new AbortController();
			const drain = async (options = {}) => {
				const stream = await db.stream("SELECT id FROM events", {}, options);
				const end = (async () => {
					for await (const _ of stream) assert.fail("there are no rows");
				})();
				return { stream, end };
			};
			const [first, second, third] = [await drain({ signal: controller.signal }), await drain(), await drain()];
			const reason = new Error("enough");
			controller.abort(reason);
			await assert.rejects(first.end, reason);
			second.stream.close();
			await second.end;
			await db.close();
			await third.end;
			await assert.rejects(db.query("SELECT 1"), failure("ABORTED", /closed/));
		}));

	test("a query that waits for rows fails if the database is closed", () =>
		withDatabase(async (db) => {
			await db.exec("CREATE STREAM events (id int32)");
			const rows = db.query("SELECT id FROM events LIMIT 1");
			await wait(20);
			await db.close();
			await assert.rejects(rows, failure("ABORTED", /was closed/));
		}));

	test("a query that does not end is refused, and one with a LIMIT is not", () =>
		withDatabase(async (db) => {
			await db.exec("CREATE STREAM events (id int32)");
			await assert.rejects(db.query("SELECT id FROM events"), failure("BAD_ARGUMENTS", /does not end/));
			const rows = db.query("SELECT id FROM events LIMIT 1");
			await wait(20);
			await db.insert("events", [{ id: 7 }]);
			assert.deepEqual((await rows).rows, [{ id: 7 }]);
		}));

	test("values of all kinds go in and come out", () =>
		withDatabase(async (db) => {
			await db.exec(`CREATE STREAM t (a array(nullable(int32)), t tuple(x int32, y string), v variant(int32, string), d dynamic,
				u uuid, i ipv4, e enum8('a' = 1, 'b' = 2), dt date, m map(string, array(int32)), b bool, big int128, l low_cardinality(string),
				j json, at datetime64(3), fine datetime64(9), s datetime, n nullable(float64))`);
			const row = {
				a: [1, null, 3],
				t: { x: 1, y: "z" },
				v: "five",
				d: 5,
				u: "61f0c404-5cb3-11e7-907b-a6006ad3dba0",
				i: "1.2.3.4",
				e: "b",
				dt: "2024-02-03",
				m: new Map([["k", [1, 2]]]),
				b: true,
				big: -(2n ** 100n),
				l: "low",
				j: { a: { b: [1, 2] }, c: 2.5 },
				at: new Date("1969-12-31T23:59:59.999Z"),
				fine: new Date("2024-02-03T04:05:06.789Z"),
				s: new Date("2024-02-03T04:05:06Z"),
				n: null,
			};
			await db.insert("t", [row]);
			const columns = Object.keys(row).join(", ");
			assert.deepEqual((await db.query(`SELECT ${columns} FROM table(t)`)).rows, [row]);
			const other = await db.query("SELECT 1::int64 AS i, now64(6) AS t, unhex('ff') AS s, to_decimal64('1.5', 3) AS d", undefined, {
				values: { int64: "number", datetime: "string", string: "bytes", decimal: "number" },
				rowMode: "array",
			});
			const [[i, t, s, d]] = other.rows as unknown as [[number, string, Uint8Array, number]];
			assert.deepEqual([i, s, d], [1, new Uint8Array([255]), 1.5]);
			assert.match(t, /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\.\d{6}$/);
		}));

	test("parameters are values and never SQL", () =>
		withDatabase(async (db) => {
			const { rows } = await db.query(
				"SELECT {s:string} AS s, {n:nullable(int32)} AS n, {a:array(string)} AS a, {t:datetime64(3)} AS t, {m:map(string, int64)} AS m",
				{ s: "it's\\\t'; DROP é", n: null, a: ["x'y", "\n"], t: new Date(1_700_000_000_123), m: new Map([["k'", 5n]]) },
			);
			const row = { s: "it's\\\t'; DROP é", n: null, a: ["x'y", "\n"], t: new Date(1_700_000_000_123), m: new Map([["k'", 5n]]) };
			assert.deepEqual(rows, [row]);
			await assert.rejects(db.query("SELECT {x:int32}"), failure("UNKNOWN_QUERY_PARAMETER", /x/));
		}));

	test("rows that do not fit are named, and none of them is stored", () =>
		withDatabase(async (db) => {
			await db.exec("CREATE STREAM t (id uint8, e enum8('a' = 1))");
			await assert.rejects(db.insert("t", [{ id: 1 }, { id: 256 }]), failure("TYPE_MISMATCH", /uint8.*256.*column id of row 1/));
			await assert.rejects(db.insert("t", [{ e: "b" }]), failure("TYPE_MISMATCH", /"b"/));
			await assert.rejects(db.insert("t", [{ di: 1 }]), failure("NO_SUCH_COLUMN_IN_STREAM", /di.*id, e/));
			await assert.rejects(db.insert("nothing", [{ id: 1 }]), failure("UNKNOWN_STREAM", /nothing/));
			await db.insert("t", [{ id: 5, di: 1 }], { ignoreUnknown: true });
			assert.deepEqual((await db.query("SELECT id, e FROM table(t)")).rows, [{ id: 5, e: "a" }]);
		}));

	test("programs without types are told what is in the wrong place", () =>
		withDatabase(async (db) => {
			const open = (options: unknown) => Timeplus.open(options as object);
			await assert.rejects(open("./data"), failure("BAD_ARGUMENTS", /takes an object.*not the string "\.\/data".* path,/));
			await assert.rejects(open({ folder: "./data" }), failure("BAD_ARGUMENTS", /no option folder.* path,/));
			await assert.rejects(open({ path: "" }), failure("BAD_ARGUMENTS", /path is empty/));
			await assert.rejects(open({ logLevel: "warn" }), failure("BAD_ARGUMENTS", /warn.*warning/));
			const settings = { max_block_size: "many" };
			await assert.rejects(open({ settings }), failure("CANNOT_PARSE_INPUT_ASSERTION_FAILED", /setting max_block_size/));
			await assert.rejects(db.connect({ database: "nope" }), failure("UNKNOWN_DATABASE", /nope/));
			await assert.rejects(db.connect({ name: "Ada" } as object), failure("BAD_ARGUMENTS", /no option name.* user,/));

			await db.exec("CREATE STREAM t (id int32)");
			for (const rows of [{ id: 1 }, undefined, "id", Promise.resolve([{ id: 1 }])]) {
				await assert.rejects(db.insert("t", rows as unknown as object[]), failure("BAD_ARGUMENTS", /array of rows.*\[row\]/));
			}
			await assert.rejects(db.insert("t", [{ id: 1 }, 2] as object[]), failure("TYPE_MISMATCH", /row 1 is number 2/));
			await assert.rejects(db.query(undefined as unknown as string), failure("BAD_ARGUMENTS", /must be a string, not undefined/));
			await assert.rejects(
				db.query("SELECT 1", { rowMode: "array" }),
				failure("BAD_ARGUMENTS", /no parameter rowMode.*after the parameters/),
			);
			await assert.rejects(
				db.query("SELECT {a:int32}", [1] as unknown as Record<string, unknown>),
				failure("BAD_ARGUMENTS", /object with names.*not Array/),
			);
			await assert.rejects(db.query("SELECT {a:string}", { a: {} }), failure("BAD_QUERY_PARAMETER", /object Object: parameter a/));
			assert.deepEqual((await db.query("SELECT {values:int32} AS a", { values: 1 })).rows, [{ a: 1 }]);
			assert.deepEqual((await db.query("SELECT count() AS n FROM table(t)")).rows, [{ n: 0n }]);
		}));

	test("rows go in and out in the formats of files", () =>
		withDatabase(async (db) => {
			await db.exec("CREATE STREAM t (id int32, name string)");
			const pieces = ['id,name\n1,"on', 'e"\n2,tw', "o\n"].map((text) => new TextEncoder().encode(text));
			await db.insertFormat("t", "CSVWithNames", pieces);
			const parquet = await (await db.queryFormat("SELECT id, name FROM table(t) ORDER BY id", "Parquet")).bytes();
			await db.insertFormat("t", "Parquet", parquet);
			const lines = await db.queryFormat("SELECT id, name, count() AS n FROM table(t) GROUP BY id, name ORDER BY id", "JSONEachRow");
			assert.equal(await lines.text(), '{"id":1,"name":"one","n":2}\n{"id":2,"name":"two","n":2}\n');
		}));

	test("connections have settings of their own", () =>
		withDatabase(
			async (db) => {
				const other = await db.connect({ settings: { max_block_size: 7 } });
				await db.exec("SET max_threads = 3");
				const sql =
					"SELECT get_setting('max_block_size') AS size, get_setting('max_threads') = 3 AS three, get_setting('max_result_rows') AS most";
				const options = { values: { int64: "number" } } as const;
				assert.deepEqual((await other.query(sql, {}, options)).rows, [{ size: 7, three: false, most: 1000 }]);
				assert.deepEqual((await db.query(sql, {}, { ...options, settings: { max_block_size: 9 } })).rows, [
					{ size: 9, three: true, most: 1000 },
				]);
				await other.close();
				await assert.rejects(other.query("SELECT 1"), failure("ABORTED", /closed/));
			},
			{ settings: { max_result_rows: 1000 } },
		));

	test("a folder keeps streams, rows and views", async () => {
		const path = mkdtempSync(join(tmpdir(), "timeplus-library-"));
		try {
			await withDatabase(
				async (db) => {
					await db.exec(`
						CREATE STREAM clicks (page string);
						CREATE MATERIALIZED VIEW counts AS SELECT page, count() AS n FROM clicks GROUP BY page EMIT ON UPDATE;
						CREATE FUNCTION twice(x int32) RETURNS int32 LANGUAGE JAVASCRIPT AS $$ function twice(xs) { return xs.map((x) => { return 2 * x; }); } $$;
					`);
					await db.insert("clicks", [{ page: "a" }, { page: "b" }, { page: "a" }]);
				},
				{ path },
			);
			await withDatabase(
				async (db) => {
					await db.insert("clicks", [{ page: "a" }]);
					assert.deepEqual((await db.query("SELECT count() AS n, twice(4) AS t FROM table(clicks)")).rows, [{ n: 4n, t: 8 }]);
					let rows: unknown[] = [];
					for (let i = 0; i < 100 && rows.length === 0; i++) {
						rows = (await db.query("SELECT page FROM table(counts) WHERE page = 'a' AND n = 3")).rows;
						await wait(20);
					}
					assert.deepEqual(rows, [{ page: "a" }]);
				},
				{ path },
			);
		} finally {
			rmSync(path, { recursive: true, force: true });
		}
	});

	test("the entry for browsers needs nothing of Node.js", () => {
		const seen = new Set<string>();
		const foreign: string[] = [];
		const visit = (file: string): void => {
			if (seen.has(file)) return;
			seen.add(file);
			const text = readFileSync(file, "utf8").replace(/`[^`]*`/g, "");
			for (const [, isType, name] of text.matchAll(/^(?:import|export)\s+(type\s)?(?:[^"';]*?\sfrom\s+)?"([^"]+)"/gm)) {
				if (isType) continue;
				if (name!.startsWith(".")) visit(resolve(dirname(file), name!));
				else foreign.push(`${file}: ${name}`);
			}
		};
		visit(resolve(import.meta.dirname, "../../src/index.ts"));
		assert.deepEqual(foreign, []);
		assert.ok(seen.size > readdirSync(resolve(import.meta.dirname, "../../src/functions")).length);
	});
});
