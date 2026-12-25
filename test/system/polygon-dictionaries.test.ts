import assert from "node:assert/strict";
import { test } from "node:test";
import { TestClient } from "./support.ts";

const KEY = "key array(array(array(tuple(float64, float64))))";
const random = (seed: number, range: number) => `to_float64(sip_hash64(number, ${seed}) % ${range})`;

/** The number of points in no polygon and two sums over all points, as Proton gives them. The layouts differ about points on borders. */
const expected = {
	"polygon_simple()": "335\t3499533\t6592352714885951223",
	"polygon_index_each()": "371\t3867945\t1162976070755681235",
	"polygon_index_cell()": "376\t3923880\t2601670405450753014",
	"polygon(max_depth 3 min_intersections 2)": "383\t4000718\t15018838815231402175",
};

test("points on the borders of polygons", async () => {
	const client = new TestClient();
	await client.run(`CREATE STREAM polygons (${KEY}, name uint64) ENGINE = MergeTree ORDER BY name`);
	await client.run(`INSERT INTO polygons SELECT [[[(x, y), (x + w, y), (x + w, y + h), (x, y + h)]]], number FROM (
		SELECT number, ${random(1, 20)} AS x, ${random(2, 20)} AS y, 1 + ${random(3, 6)} AS w, 1 + ${random(4, 6)} AS h FROM numbers(30))`);
	await client.run(`INSERT INTO polygons SELECT [[[(x, y), (x + w, y + 1.5), (x + 2, y + h)]]], number + 1000 FROM (
		SELECT number, ${random(11, 200)} / 10 AS x, ${random(12, 200)} / 10 AS y, 3 + ${random(13, 6)} AS w, 2 + ${random(14, 6)} AS h FROM numbers(30))`);
	for (const [i, [layout, sums]] of Object.entries(expected).entries()) {
		await client.run(`CREATE DICTIONARY d${i} (${KEY}, name uint64) PRIMARY KEY key
			SOURCE(TIMEPLUS(STREAM 'polygons')) LAYOUT(${layout}) LIFETIME(0)`);
		const found = await client.run(`SELECT count_if(n = 9999), sum(n), group_bit_xor(sip_hash64(x, y, n)) FROM (
			SELECT to_float64(number % 28) AS x, to_float64(int_div(number, 28)) AS y, dict_get_or_default('d${i}', 'name', (x, y), 9999) AS n
			FROM numbers(784))`);
		assert.equal(found.trim(), sums, layout);
	}
});
