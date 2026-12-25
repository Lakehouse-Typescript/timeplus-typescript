import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { ByteReader } from "../../src/common/bytes.ts";
import { NativeReader } from "../../src/formats/index.ts";
import { isShortInput } from "../../src/server/wire/byte-input.ts";
import { startServer, type TestServer } from "./support.ts";

/** Columns whose parts can be missing without a sign in the first of them. */
const expressions = [
	"to_uint8(number)",
	"to_string(number)",
	"if(number % 2 = 0, to_nullable(to_uint32(number)), null)",
	"[number, 1]",
	"[to_nullable(to_uint8(number)), null]",
	"(to_uint8(number), to_string(number), to_float64(number))",
	"map_cast('a', number, 'b', to_uint64(3))",
	"to_low_cardinality(to_string(number % 2))",
	"to_low_cardinality(to_nullable(to_string(number)))",
	"cast(if(number % 2 = 0, 'x', 'yy'), 'fixed_string(2)')",
	"cast(number, 'variant(string, uint64)')",
	"cast(number, 'dynamic')",
	`cast(concat('{"a":', to_string(number), '}'), 'json')`,
	"[(number, 'x')]",
];

describe("blocks from a connection", () => {
	let server: TestServer;
	before(async () => {
		server = await startServer();
	});
	after(() => server.stop());

	it("are read from any place on where the bytes had not come yet", async () => {
		for (const expression of expressions) {
			const body = `select ${expression} as x, number as y from numbers(5) format Native settings allow_experimental_json_type = 1`;
			const answer = await fetch(`http://127.0.0.1:${server.http}/?user=proton&password=proton%40t%2B`, { method: "POST", body });
			const bytes = new Uint8Array(await answer.arrayBuffer());
			assert.equal(answer.status, 200, `${expression}: ${Buffer.from(bytes)}`);
			const whole = new NativeReader().read(new ByteReader(bytes))!;
			const values = JSON.stringify(whole.columns.map(({ column }) => Array.from({ length: 5 }, (_, i) => String(column.get(i)))));
			for (let cut = 1; cut < bytes.length; cut++) {
				const reader = new NativeReader();
				const first = new ByteReader(bytes, 0, cut);
				assert.throws(() => reader.readOn(first), isShortInput, `${expression} cut at ${cut} of ${bytes.length}`);
				const block = reader.readOn(new ByteReader(bytes, first.position));
				const again = block.columns.map(({ column }) => Array.from({ length: 5 }, (_, i) => String(column.get(i))));
				assert.equal(JSON.stringify(again), values);
			}
		}
	});
});
