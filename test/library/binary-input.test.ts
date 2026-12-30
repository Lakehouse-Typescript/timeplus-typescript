import assert from "node:assert/strict";
import { test } from "node:test";
import { Timeplus } from "../../src/node.ts";

const formats = ["ArrowStream", "Arrow"];
const values = [
	{ id: -9223372036854775808n, city: "東京", temperature: 12.75 },
	{ id: 9007199254740993n, city: "Mühle\nwest", temperature: null },
	{ id: 9223372036854775807n, city: "", temperature: -1.25 },
];

for (const format of formats) {
	test(`${format} keeps numbers and text in a nonzero-offset Node buffer`, async () => {
		const db = await Timeplus.open();
		try {
			const schema = "(id int64, city string, temperature nullable(float64))";
			await db.exec(`CREATE STREAM src ${schema}; CREATE STREAM dst ${schema}`);
			await db.insert("src", values);
			const settings = { output_format_arrow_compression_method: "none", output_format_arrow_string_as_string: true };
			const file = await (
				await db.queryFormat("SELECT id, city, temperature FROM table(src) ORDER BY id", format, undefined, { settings })
			).bytes();
			for (const split of [false, true]) {
				const slab = Buffer.alloc(file.length + 32, 0x66);
				slab.set(file, 5);
				const input = slab.subarray(5, 5 + file.length);
				await db.insertFormat("dst", format, split ? [input.subarray(0, 19), input.subarray(19)] : input);
				assert.deepEqual([...input], [...file]);
				slab.fill(0x33);
				const { rows } = await db.query("SELECT id, city, temperature FROM table(dst) ORDER BY id");
				assert.deepEqual(rows, split ? values.flatMap((row) => [row, row]) : values);
			}
		} finally {
			await db.close();
		}
	});
}
