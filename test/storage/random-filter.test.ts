import assert from "node:assert/strict";
import { test } from "node:test";
import { TestClient } from "../system/support.ts";

// A part of 1000 rows: the chance that no row or every row has an even random number is 2^-1000.

const conditions = [
	"rand() % 2 = 0",
	"a != 1 AND rand() % 2 = 0",
	"rand64() % 2 = 0 AND _part != ''",
	"_part != '' OR rand() % 2 = 0",
	"array_exists(x -> rand() % 2 = x, [0])",
	"array_exists(x -> rand(x) % 2 = 0, [0])",
	"not (rand() % 2 = 0)",
	"running_difference(1) = 0",
	"row_number_in_block() % 2 = 0",
];

for (const engine of ["MergeTree ORDER BY a", "MergeTree PARTITION BY a % 2 ORDER BY a", "Memory"]) {
	test(`random conditions choose rows and not parts: ${engine}`, async () => {
		const client = new TestClient();
		await client.run(`CREATE STREAM t (a int32) ENGINE = ${engine}`, "INSERT INTO t SELECT number + 2 FROM numbers(1000)");
		for (const condition of conditions) {
			for (const place of ["WHERE", "PREWHERE"]) {
				if (place === "PREWHERE" && (engine === "Memory" || condition.includes("_part"))) continue;
				const isAll = condition.startsWith("running") || condition.includes(" OR ");
				if (engine === "Memory" && condition.includes("_part")) continue;
				for (let i = 0; i < 6; i++) {
					const count = Number(await client.run(`SELECT count() FROM t ${place} ${condition}`));
					assert.ok(isAll ? count === 1000 : count > 0 && count < 1000, `${place} ${condition}: ${count}`);
				}
			}
		}
	});
}
