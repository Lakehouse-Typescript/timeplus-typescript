import assert from "node:assert/strict";
import { test } from "node:test";
import { aliasOrColumnName, columnName, parseExpression } from "../../src/parser/index.ts";

/** Expressions and the names of their columns, from `DESCRIBE (SELECT …)`. */
const names: readonly (readonly [expression: string, name: string])[] = [
	["to_datetime64('2020-01-01 00:00:00', 3)", "to_datetime64('2020-01-01 00:00:00', 3)"],
	["[1, 2]::array(uint8)", "cast('[1, 2]', 'array(uint8)')"],
	["1 + 2 * 3", "plus(1, multiply(2, 3))"],
	["array_map(x -> x + 1, [1, 2])", "array_map(lambda(tuple_cast(x), plus(x, 1)), [1, 2])"],
	["array_map((x, y) -> x * y, [1], [2])", "array_map(lambda(tuple_cast(x, y), multiply(x, y)), [1], [2])"],
	["-1", "-1"],
	["- 1", "-1"],
	["-(1)", "negate(1)"],
	["1.0", "1."],
	["1e30", "1e30"],
	["0xff", "255"],
	["1_000", "1000"],
	["'it''s\\n'", "'it\\'s\\n'"],
	["null", "NULL"],
	["true", "true"],
	["nan", "nan"],
	["-inf", "-inf"],
	["(1, 'a')", "(1, 'a')"],
	["(1, (2, 3))", "(1, (2, 3))"],
	["[(1, 2)]", "[(1, 2)]"],
	["[]", "[]"],
	["[[]]", "[[]]"],
	["[(1 + 1, 2)]", "array_cast(tuple_cast(plus(1, 1), 2))"],
	["case when 1 = 2 then 'a' else 'b' end", "multi_if(equals(1, 2), 'a', 'b')"],
	["case 1 when 1 then 'a' else 'b' end", "case_with_expression(1, 1, 'a', 'b')"],
	["to_nullable(1) is not null", "is_not_null(to_nullable(1))"],
	["1 between 0 and 2", "and(greater_or_equals(1, 0), less_or_equals(1, 2))"],
	["2 not between 0 and 2", "or(less(2, 0), greater(2, 2))"],
	["not 1", "not(1)"],
	["'a' || 'b' || 'c'", "concat('a', 'b', 'c')"],
	["1 and 0 and 1 or 0", "or(and(1, 0, 1), 0)"],
	["cast(1 as string)", "cast(1, 'string')"],
	["cast('1', 'uint8')", "cast('1', 'uint8')"],
	["'2020-01-01'::date", "cast('2020-01-01', 'date')"],
	["date '2020-01-01'", "to_date('2020-01-01')"],
	["interval 1 day", "INTERVAL 1 DAY"],
	["now() + 5s", "plus(now(), 5s)"],
	["today() - 3d", "minus(today(), 3d)"],
	["extract(year from today())", "to_year(today())"],
	[
		"trim(both 'a' from 'aba')",
		"replace_regexp_all('aba', concat('^[', regexp_quote_meta('a'), ']+|[', regexp_quote_meta('a'), ']+$'), '')",
	],
	["substring('abc' from 1 for 2)", "substring('abc', 1, 2)"],
	["position('a' in 'ba')", "position('ba', 'a')"],
	["[1, 2][1]", "array_element([1, 2], 1)"],
	["(1, 'a').1", "tuple_element((1, 'a'), 1)"],
	["quantile(0.5)(1)", "quantile(0.5)(1)"],
	["sum(2) filter (where 1)", "sum_if(2, 1)"],
	["toString(1)", "to_string(1)"],
	["toDateTime64('2020-01-01', 3)", "to_datetime64('2020-01-01', 3)"],
	["1 in (1, 2)", "in(1, (1, 2))"],
	["1 in (1)", "in(1, 1)"],
	["'a' not like 'b%'", "not_like('a', 'b%')"],
	["date_add(day, 1, today())", "plus(today(), to_interval_day(1))"],
	["'{\"a\": 1}':a", "json_value('{\"a\": 1}', '$.`a`')"],
	[
		"sum(3) over (partition by 1 order by 2 rows between 1 preceding and current row)",
		"sum(3) OVER (PARTITION BY 1 ORDER BY 2 ASC ROWS BETWEEN 1 PRECEDING AND CURRENT ROW)",
	],
	["18446744073709551616", "18446744073709552000."],
	[`[${Array.from({ length: 101 }, (_, i) => i).join()}]`, "__array_5337980684173817107_8873046382797886211"],
];

test("names of columns", () => {
	for (const [expression, name] of names) assert.equal(columnName(parseExpression(expression, { clickhouseCompatible: true })), name);
	assert.equal(columnName(parseExpression("a.b + t.c AS x")), "plus(a.b, t.c)");
	assert.equal(aliasOrColumnName(parseExpression("a + 1 AS x")), "x");
});
