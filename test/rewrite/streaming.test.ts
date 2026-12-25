import assert from "node:assert/strict";
import { test } from "node:test";
import "../../src/functions/dates/index.ts";
import {
	addEventTimeCondition,
	applyEmitLast,
	collectSeekPoints,
	parseSeekTo,
	rewritePartitionBy,
	semanticOf,
	semanticsOfQuery,
	shareJsonValues,
	substituteStreamingFunctions,
	trackChanges,
} from "../../src/interpreter/rewrite/index.ts";
import type { TableColumns } from "../../src/interpreter/tables.ts";
import { columnName, formatNode, parseStatement, type SelectQuery, type SelectUnion } from "../../src/parser/index.ts";
import { parseType } from "../../src/types/index.ts";
import { contextWith } from "./support.ts";

const parse = (sql: string): SelectQuery => (parseStatement(sql) as SelectUnion).queries[0] as SelectQuery;

/** Compares a query with what a function makes of it. */
function checkWith(change: (select: SelectQuery) => void, ...cases: readonly (readonly [sql: string, expected: string])[]): void {
	for (const [sql, expected] of cases) {
		const select = parse(sql);
		let result: string;
		try {
			change(select);
			result = formatNode(select).trimEnd();
		} catch (error) {
			result = (error as Error).message;
		}
		assert.equal(result, expected, sql);
	}
}

test("functions have their streaming kind, but keep their names", () => {
	const names = (sql: string, options: { streaming: boolean; changelog: boolean }): string[] => {
		const select = parse(sql);
		substituteStreamingFunctions(select, options, contextWith());
		assert.equal(formatNode(select), formatNode(parse(sql)));
		return select.select.map((node) => (node.kind === "function" ? `${node.name}/${node.args.map(columnName).join(",")}` : ""));
	};
	const changelog = { streaming: true, changelog: true };
	assert.deepEqual(names("select now(), now64(3), count(), sum(v), unique(v) from st", { streaming: true, changelog: false }), [
		"__streaming_now/",
		"__streaming_now64/3",
		"count/",
		"sum/v",
		"unique/v",
	]);
	assert.deepEqual(names("select count(), count(v), sum(v), sum_if(v, k > 1), min_k(v, 3) from st", changelog), [
		"__count_retract/_tp_delta",
		"__count_retract/_tp_delta",
		"__sum_retract/v,_tp_delta",
		"__sum_retract_if/v,_tp_delta,greater(k, 1)",
		"__min_k_retract/v,3,_tp_delta",
	]);
	assert.deepEqual(names("select now(), count() from st", { streaming: false, changelog: false }), ["now/", "count/"]);
	assert.throws(() => names("select latest(v) from st", changelog), {
		message: "latest aggregation function is not supported in changelog query processing",
	});
	assert.throws(() => names("select __streaming_now()", { streaming: false, changelog: false }), {
		message: "__streaming_now function is private and is not supposed to be used directly in a query",
	});
});

test("PARTITION BY", () => {
	checkWith(
		(select) => rewritePartitionBy(select, contextWith()),
		["select k, sum(v) from st partition by k", "SELECT k, sum(v) FROM st PARTITION BY k GROUP BY k"],
		["select k, sum(v) from st partition by k group by i", "SELECT k, sum(v) FROM st PARTITION BY k GROUP BY i, k"],
		["select sum(v) over (partition by k) from st", "SELECT sum(v) OVER (PARTITION BY k) FROM st"],
	);
});

test("values of the same JSON text are read together", () => {
	checkWith(
		shareJsonValues,
		[
			"select raw:a, raw:b from st",
			"WITH json_values(raw, '$.`a`', '$.`b`') AS __json_values_raw SELECT __json_values_raw[1] AS `raw:a`, __json_values_raw[2] AS `raw:b` FROM st",
		],
		["select raw:a, count() from st", "SELECT raw:a, count() FROM st"],
	);
});

test("EMIT LAST", () => {
	checkWith(
		(select) => applyEmitLast(select, contextWith()),
		["select * from st emit last 5m", "SELECT * FROM st WHERE _tp_time >= (now64(3, 'UTC') - 5m) EMIT"],
		[
			"select count() from st emit last 5m",
			"SELECT count() FROM hop(st, _tp_time, to_interval_second(2), to_interval_second(300)) WHERE _tp_time >= (now64(3, 'UTC') - to_interval_second(300)) GROUP BY window_end EMIT",
		],
	);
});

test("what the rows of a query mean", () => {
	const plain = { hasAggregates: false, emitsChangelog: false };
	const join = { right: semanticOf("versioned_kv"), type: "inner", strictness: "all" } as const;
	const summary = (...args: Parameters<typeof semanticsOfQuery>): string => {
		const { input, output, trackLeft, trackRight } = semanticsOfQuery(...args);
		const kind = (semantic: typeof input): string => (semantic.changelog ? "changelog" : semantic.storage);
		return `${kind(input)} ${kind(output)}${trackLeft ? " left" : ""}${trackRight ? " right" : ""}`;
	};
	assert.equal(summary(semanticOf("append"), plain), "append append");
	assert.equal(summary(semanticOf("versioned_kv"), plain), "versioned_kv versioned_kv");
	assert.equal(summary(semanticOf("versioned_kv"), { ...plain, hasAggregates: true }), "changelog append left");
	assert.equal(summary(semanticOf("versioned_kv"), { ...plain, emitsChangelog: true }), "changelog changelog left");
	assert.equal(summary(semanticOf("append"), { ...plain, hasAggregates: true, readsAggregation: true }), "changelog append left");
	assert.equal(summary(semanticOf("versioned_kv"), { ...plain, hasAggregates: true, appendOnly: true }), "append append");
	assert.equal(summary(semanticOf("versioned_kv"), { ...plain, join }), "mutable mutable left right");
	assert.equal(summary(semanticOf("append"), { ...plain, join }), "append append right");
	assert.equal(summary(semanticOf("versioned_kv", false), { ...plain, hasAggregates: true }), "append append");
	assert.throws(() => semanticsOfQuery(semanticOf("append"), { ...plain, emitsChangelog: true }), {
		message: "Not implemented for emit changelog from append stream",
	});
	assert.throws(() => semanticsOfQuery(semanticOf("changelog"), { ...plain, join: { ...join, strictness: "any" } }), {
		message: "The left data stream semantic of Inner Any JOIN is expected to be 'Append', but got 'Changelog'",
	});
	assert.throws(() => semanticsOfQuery(semanticOf("append"), { ...plain, join: { ...join, right: semanticOf("changelog", false) } }), {
		message: "The filled join data doesn't support changelog processing",
	});
});

test("changelogs", () => {
	const options = { trackLeft: false, trackRight: false, changelogOutput: false, changelogInput: false, isSubquery: true };
	checkWith(
		(select) => trackChanges(select, { ...options, trackLeft: true }),
		["select count() from (select k from vkv)", "SELECT count() FROM (SELECT k FROM vkv EMIT CHANGELOG)"],
		["select count() from vkv", "SELECT count() FROM vkv"],
	);
	checkWith(
		(select) => trackChanges(select, { ...options, changelogOutput: true }),
		["select k from vkv emit changelog", "SELECT k, _tp_delta FROM vkv EMIT CHANGELOG"],
		["select * from vkv emit changelog", "SELECT *, _tp_delta FROM vkv EMIT CHANGELOG"],
		["select _tp_delta as d from vkv", "The identifier '_tp_delta AS d' doesn't support an alias"],
		[
			"select k, _tp_delta, _tp_delta from vkv",
			"Multiple '_tp_delta' columns are found in subquery SELECT : k, _tp_delta, _tp_delta. Only one is supported",
		],
	);
	checkWith(
		(select) => trackChanges(select, { ...options, changelogOutput: true, isSubquery: false }),
		["select k from vkv emit changelog", "The query with changelog output requires selecting the `_tp_delta` column explicitly"],
	);
});

test("seek points", () => {
	const now = Date.UTC(2024, 2, 31, 12);
	const points = (setting: string): string =>
		parseSeekTo(setting, now)
			.map(({ by, point }) => `${by} ${point}`)
			.join(", ");
	assert.equal(points(""), "sequence -1");
	assert.equal(points("earliest,latest,17"), "sequence -2, sequence -1, sequence 17");
	assert.equal(points("-1h"), `time ${now - 3_600_000}`);
	assert.equal(points("-1M"), `time ${Date.UTC(2024, 1, 29, 12)}`);
	assert.equal(points("-1y"), `time ${Date.UTC(2023, 2, 31, 12)}`);
	assert.equal(points("2020-01-01T01:12:45.123+08:00"), `time ${Date.UTC(2019, 11, 31, 17, 12, 45, 123)}`);
	assert.throws(() => points("5,2023-01-01"), { message: "Mixing sequence number and absolute time seek to is not supported" });
	assert.throws(() => points("abc"), /^DbError: Invalid seek_to 'abc'\. /);

	checkWith(
		(select) => addEventTimeCondition(select, 1672502400500n),
		["select k from st where i > 1", "SELECT k FROM st WHERE (_tp_time >= to_datetime64(1672502400500 / 1000, 3, 'UTC')) AND (i > 1)"],
	);

	const columns = ["i", "_tp_time", "_tp_sn"].map((name) => ({ name, type: parseType("int64") }));
	const table: TableColumns = { table: { database: "", table: "st", alias: "" }, columns, hidden: [], alias: [], materialized: [] };
	const seek = (condition: string): string => {
		const select = parse(`select k from st where ${condition}`);
		const [found] = collectSeekPoints(select, [table], contextWith());
		return `${found ? `${found.by} ${found.point}` : "none"}: ${formatNode(select.where!)}`;
	};
	assert.equal(seek("i > 1"), "none: i > 1");
	assert.equal(seek("_tp_time > earliest_timestamp()"), "sequence -2: true");
	assert.equal(seek("_tp_time >= '2023-01-01' and i > 1"), "time 1672531200000: (_tp_time >= '2023-01-01') AND (i > 1)");
	assert.equal(seek("_tp_sn > 5"), "sequence 5: _tp_sn > 5");
	assert.throws(() => seek("_tp_time > i"), {
		message: "The event time predicate expression must be constant timestamp string or expression. But got 'i'",
	});
});
