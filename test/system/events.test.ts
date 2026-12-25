import assert from "node:assert/strict";
import { test } from "node:test";
import { TestClient } from "./support.ts";

test("system.events counts parts, limits and errors", async () => {
	const client = new TestClient();
	const eventsOf = (names: string): Promise<string> =>
		client.run(`SELECT event, value FROM system.events WHERE event IN (${names}) ORDER BY event FORMAT CSV`);
	await client.run(
		"CREATE STREAM ev (a int32) ENGINE = MergeTree ORDER BY a SETTINGS index_granularity = 100",
		"INSERT INTO ev SELECT number FROM numbers(1000)",
		"INSERT INTO ev SELECT number + 5000 FROM numbers(10)",
		"SELECT * FROM ev WHERE a BETWEEN 150 AND 250 OR a > 5000",
	);
	assert.equal(
		await eventsOf("'SelectedParts', 'SelectedRanges', 'SelectedMarks'"),
		'"SelectedMarks",3\n"SelectedParts",2\n"SelectedRanges",2',
	);
	await client.run("OPTIMIZE STREAM ev FINAL");
	assert.equal(
		await eventsOf("'InsertedCompactParts', 'MergedIntoCompactParts', 'MergedRows', 'MergeTreeDataWriterRows'"),
		'"InsertedCompactParts",2\n"MergeTreeDataWriterRows",1010\n"MergedIntoCompactParts",1\n"MergedRows",1010',
	);
	const grouped =
		"SELECT number, count() FROM numbers(100000) GROUP BY number SETTINGS max_rows_to_group_by = 1000, group_by_overflow_mode";
	for (const mode of ["any", "break", "throw"]) await client.run(`${grouped} = '${mode}'`);
	assert.equal(await eventsOf("'OverflowAny', 'OverflowBreak', 'OverflowThrow'"), '"OverflowAny",1\n"OverflowBreak",1\n"OverflowThrow",1');
});

test("system.functions names what queries can call in any case", async () => {
	const client = new TestClient();
	assert.equal(
		await client.run(
			"SELECT name, is_aggregate, case_insensitive, alias_to FROM system.functions " +
				"WHERE name IN ('__sum_retract', 'array_join', 'flatten', 'fqdn', 'node_uuid', 'not_in') ORDER BY name FORMAT CSV",
		),
		'"__sum_retract",1,1,""\n"array_join",0,1,""\n"flatten",0,0,"array_flatten"\n"fqdn",0,0,""\n"node_uuid",0,0,"server_uuid"\n"not_in",0,1,""',
	);
	assert.equal(await client.run("SELECT Not_In(3, (1, 2)), Array_Join([7])"), "true\t7");
	assert.equal(
		await client.run(
			"WITH (SELECT stochastic_linear_regression_state(0.1, 0.0, 5, 'SGD')(number * 2 + 1, number) FROM numbers(10)) AS model " +
				"SELECT round(eval_ml_method(model, 3), 6)",
		),
		"-16.2",
	);
});
