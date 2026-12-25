import assert from "node:assert/strict";
import { test } from "node:test";
import { Settings } from "../../src/common/settings.ts";
import { LocalEngine } from "../../src/engine.ts";
import { QueryContext, Session } from "../../src/interpreter/context.ts";
import type { Chunk } from "../../src/processors/chunk.ts";
import { ColumnsDescription } from "../../src/storage/columns.ts";
import { Pcg64 } from "../../src/storage/random/pcg64.ts";
import { RandomSource, type RandomSourceOptions } from "../../src/storage/random/source.ts";
import { parseType, types } from "../../src/types/index.ts";
import { TestClient } from "../system/support.ts";

test("generate_random gives the rows of a seed", async () => {
	const client = new TestClient();
	assert.equal(
		await client.run("SELECT * FROM generate_random('a uint8, b int32, c float64, e nullable(int16), f array(uint8)', 7, 5, 3) LIMIT 3"),
		"22\t1989680878\t-0.01971053227496999\t-26229\t[209]\n82\t153690360\t-1.888242339435168e-144\t-9983\t[53]\n" +
			"144\t-2072362912\t-5.810207028214779e138\t-956\t[179]",
	);
	assert.equal(
		await client.run(
			"SELECT sum(city_hash64(*)), count() FROM (SELECT * FROM generate_random('a string, b array(float64), c date32, d datetime64(3), " +
				"e decimal(38,9), f uuid, g enum8(\\'x\\' = 1, \\'y\\' = 5), k int256', 5, 300, 40) LIMIT 7000)",
		),
		"16440874641520565473\t7000",
	);
	await client.run("CREATE STREAM g (a uint16, s string) ENGINE = GenerateRandom(3, 4, 2)");
	assert.equal(await client.run("SELECT a, hex(s) FROM g LIMIT 3"), "53138\t2B25\n35341\t765C\n65014");
});

/** The rows that a random stream gives in each step of a clock. */
async function rowsPerStep(options: Partial<RandomSourceOptions>, step: number, steps: number): Promise<number[]> {
	let now = 0;
	const context = new QueryContext(new Session(new LocalEngine()), { settings: new Settings() });
	const columns = new ColumnsDescription([{ name: "a", type: types.uint8, comment: "" }]);
	const header = [{ name: "a", type: parseType("uint8") }];
	const source = new RandomSource(header, {
		random: new Pcg64(1n),
		columns,
		context,
		shard: 0,
		blockSize: 100,
		streaming: true,
		rowsPerSecond: 0,
		interval: 100,
		total: 0,
		maxBytes: 1 << 30,
		clock: () => now,
		...options,
	});
	const counts: number[] = [];
	for (let i = 0; i < steps; i++) {
		now += step;
		const next = source.next();
		if (next instanceof Promise) {
			counts.push(0);
			// The answer of a source that waits comes with the next step.
			now = 1e9;
			await next;
			break;
		}
		counts.push((next as Chunk | undefined)?.rows ?? -1);
	}
	source.close();
	return counts;
}

test("rows come at the speed that is asked for", async () => {
	assert.deepEqual(await rowsPerStep({ total: 250 }, 1, 4), [100, 100, 50, -1]);
	assert.deepEqual(await rowsPerStep({ rowsPerSecond: 25, interval: 100 }, 101, 11), [7, 2, 2, 2, 2, 2, 2, 2, 2, 2, 7]);
	assert.deepEqual(await rowsPerStep({ rowsPerSecond: 0.5 }, 2000, 3), [1, 1, 1]);
	assert.deepEqual(await rowsPerStep({ rowsPerSecond: 10, interval: 300 }, 50, 3), [4, 0]);
});

test("random streams compute defaults", async () => {
	const client = new TestClient();
	await client.run(
		"CREATE RANDOM STREAM r (a uint8 DEFAULT 7, b string DEFAULT to_string(a), n uint16 DEFAULT rand() % 5) SETTINGS eps = 1000, interval_time = 10",
	);
	assert.equal(await client.run("SELECT DISTINCT a, b, n < 5 FROM table(r)"), "7\t7\ttrue");
	assert.equal(await client.run("SELECT count() FROM (SELECT * FROM r LIMIT 4)"), "4");
	assert.match(await client.run("SHOW CREATE r"), /^CREATE RANDOM STREAM default\.r/);
});
