import assert from "node:assert/strict";
import { test } from "node:test";
import { normalizedQueryHash, normalizeQuery, toOneLineQuery } from "../../src/parser/index.ts";

/** Queries with the results of `normalize_query`, `normalize_query_keep_names` and the hashes of both. */
const queries: readonly (readonly [query: string, normal: string, withNames: string, hash: bigint, hashWithNames: bigint])[] = [
	[
		"select 1, 'a', -3 from t where x in (1, 2, 3) and y = 'b' -- comment",
		"select ?.. from t where x in (?..) and y = ? ",
		"select ?.. from t where x in (?..) and y = ? ",
		12672508670560264209n,
		12672508670560264209n,
	],
	[
		"SELECT  a123, `long name`, a12, f123(5) from t\n\n limit 10, 20 ;",
		"SELECT `?`, `?`, a12, f123(?) from t limit ?.. ;",
		"SELECT a123, `long name`, a12, f123(?) from t limit ?.. ;",
		14576210067150444657n,
		10078425272158452545n,
	],
	["  select [1, 2, -3], (4), x", "select [?..], (?), x", "select [?..], (?), x", 4554142196477398202n, 4554142196477398202n],
	[
		"insert into t values (1, 'a'), (2, 'b')",
		"insert into t values (?..), (?..)",
		"insert into t values (?..), (?..)",
		17745335908823430693n,
		17745335908823430693n,
	],
	[
		"select a550e8400e29b41d4a716446655440000xyz, 1 as `b 1`, $$text$$",
		"select `?`, ? as `?`, ?",
		"select a550e8400e29b41d4a716446655440000xyz, ? as `b 1`, ?",
		18429913841171518045n,
		7578380554271846108n,
	],
];

test("queries without their literals", () => {
	for (const [query, normal, withNames, hash, hashWithNames] of queries) {
		assert.equal(normalizeQuery(query), normal);
		assert.equal(normalizeQuery(query, true), withNames);
		assert.equal(normalizedQueryHash(query), hash);
		assert.equal(normalizedQueryHash(query, true), hashWithNames);
	}
});

test("queries in one line", () => {
	assert.equal(toOneLineQuery("SELECT 1,\n\t2 -- two\nFROM t"), "SELECT 1, 2 -- two\n FROM t");
});
