import assert from "node:assert/strict";
import { test } from "node:test";
import { children, cloneNode, formatNode, parseExpression, parseStatement, parseStatements, walk } from "../../src/parser/index.ts";

test("several statements in one text", () => {
	const text = "SELECT 1; INSERT INTO t VALUES (1), (2)\nSELECT ';';;\nINSERT INTO t FORMAT CSV\n1,2\n";
	const found = parseStatements(text).map(({ statement, begin, end }) => [statement.kind, text.slice(begin, end).trim()]);
	assert.deepEqual(found, [
		["union", "SELECT 1;"],
		["insert", "INSERT INTO t VALUES (1), (2)"],
		["union", "SELECT ';';"],
		["insert", "INSERT INTO t FORMAT CSV\n1,2"],
	]);
});

test("where the data of INSERT start", () => {
	const dataOf = (sql: string): string | undefined => {
		const statement = parseStatement(sql, { allowSettingsAfterFormat: true });
		return statement.kind === "insert" && statement.dataStart !== undefined ? sql.slice(statement.dataStart) : undefined;
	};
	assert.equal(dataOf("INSERT INTO t VALUES (1), (2)"), "(1), (2)");
	assert.equal(dataOf("INSERT INTO t FORMAT TSV\n 1\t2\n"), " 1\t2\n");
	assert.equal(dataOf("INSERT INTO t FORMAT TSV  1\t2"), "1\t2");
	assert.equal(dataOf("INSERT INTO t FORMAT TSV SETTINGS a = 1 (1)"), "(1)");
	assert.equal(dataOf("INSERT INTO t SELECT 1"), undefined);
	assert.throws(() => dataOf("INSERT INTO t FORMAT TSV;\n1"), /^DbError: You have excessive ';' symbol/);
});

test("names of functions and types in ClickHouse", () => {
	const convert = (sql: string): string => formatNode(parseExpression(sql, { clickhouseCompatible: true }));
	assert.equal(convert("toDateTime64(x, 3)"), "to_datetime64(x, 3)");
	assert.equal(convert("ARRAYMAP(x -> URLHierarchy(x), [toYYYYMM(y)])"), "array_map(x -> url_hierarchy(x), [to_YYYYMM(y)])");
	assert.equal(convert("x::LowCardinality(FixedString(3))"), "cast(x, 'low_cardinality(fixed_string(3))')");
	assert.equal(formatNode(parseExpression("toDate(x)")), "toDate(x)");
});

test("nodes inside of nodes", () => {
	const statement = parseStatement("SELECT a, f(b) FROM t WHERE c SETTINGS x = 1");
	const kinds: string[] = [];
	walk(statement, (node) => {
		kinds.push(node.kind);
		return node.kind !== "function";
	});
	assert.deepEqual(kinds, ["union", "select", "identifier", "function", "table", "table_expression", "identifier", "identifier"]);
	const copy = cloneNode(statement);
	assert.deepEqual(copy, statement);
	assert.notEqual(children(copy)[0], children(statement)[0]);
});

test("long lists", () => {
	const numbers = Array.from({ length: 100_000 }, (_, i) => i);
	const parse = (list: string) => parseExpression(`[${list}]`, { maxSize: 0 });
	assert.equal(children(parse(numbers.map((i) => `a + ${i}`).join())).length, numbers.length);
	assert.equal(formatNode(parse(numbers.join(", "))), `[${numbers.join(", ")}]`);
});
