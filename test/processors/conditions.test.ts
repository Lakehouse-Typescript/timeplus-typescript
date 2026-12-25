import assert from "node:assert/strict";
import { test } from "node:test";
import { run } from "./support.ts";

// All expected values come from Proton 3.0.33.

test("constant conditions have to be bool or uint8", async () => {
	const refused = (type: string): string =>
		`Code: 59. DB::Exception: Illegal type ${type} of column for constant filter. Must be bool or nullable(bool). (ILLEGAL_TYPE_OF_COLUMN_FOR_FILTER)`;
	assert.equal(await run("SELECT number FROM numbers(2) WHERE 1"), "0\n1");
	assert.equal(await run("SELECT number FROM numbers(2) WHERE 1::low_cardinality(uint8)"), "0\n1");
	assert.equal(await run("SELECT number FROM numbers(2) WHERE null"), "");
	assert.equal(await run("SELECT number FROM numbers(2) WHERE 300"), refused("uint16"));
	assert.equal(await run("SELECT number FROM numbers(2) WHERE 1::nullable(uint16)"), refused("nullable(uint16)"));
	assert.equal(await run("SELECT * FROM (SELECT number, 1.5 AS a FROM numbers(2)) WHERE a"), refused("float64"));
	assert.equal(await run("SELECT count() FROM numbers(2) HAVING 300"), refused("uint16"));
	assert.equal(
		await run("SELECT number FROM numbers(2) WHERE materialize(300)"),
		"Code: 59. DB::Exception: Illegal type uint16 of column for filter. Must be bool, uint8, nullable(bool), nullable(uint8) or const variants of them. (ILLEGAL_TYPE_OF_COLUMN_FOR_FILTER)",
	);
});

test("errors of functions come without rows too", async () => {
	assert.equal(
		await run("SELECT if(number = 5, 1::decimal(10, 2), 2::decimal(10, 0)) FROM numbers(0)"),
		"Code: 48. DB::Exception: Conditional functions with different decimal scales. (NOT_IMPLEMENTED)",
	);
	assert.equal(
		await run("SELECT x::string FROM (SELECT null AS x FROM numbers(0))"),
		"Code: 70. DB::Exception: Cannot convert NULL to a non-nullable type. (CANNOT_CONVERT_TYPE)",
	);
	assert.equal(
		await run("SELECT number, max(number), min(number), avg(number) FROM numbers(3)"),
		"Code: 215. DB::Exception: Column `number` is not under aggregate function and not in GROUP BY. Have columns: ['avg(number)','min(number)','max(number)']. (NOT_AN_AGGREGATE)",
	);
});
