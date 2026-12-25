import assert from "node:assert/strict";
import { test } from "node:test";
import { normalizeUnions, separateIntersectExcept } from "../../src/interpreter/rewrite/index.ts";
import { checkTreeLimits, dumpTree, parseExpression, parseStatement, statementTree, treeHash } from "../../src/parser/index.ts";

/** What `EXPLAIN AST` shows. */
const trees: readonly (readonly [query: string, tree: string])[] = [
	[
		"select a, 1 + b as c, count(distinct x) from db.t as t where a in (1, 2) order by a desc limit 1",
		`
SelectWithUnionQuery (children 1)
 ExpressionList (children 1)
  SelectQuery (children 5)
   ExpressionList (children 3)
    Identifier a
    Function plus (alias c) (children 1)
     ExpressionList (children 2)
      Literal uint64_1
      Identifier b
    Function count_distinct (children 1)
     ExpressionList (children 1)
      Identifier x
   TablesInSelectQuery (children 1)
    TablesInSelectQueryElement (children 1)
     TableExpression (children 1)
      TableIdentifier db.t (alias t)
   Function in (children 1)
    ExpressionList (children 2)
     Identifier a
     Literal tuple_(uint64_1, uint64_2)
   ExpressionList (children 1)
    OrderByElement (children 1)
     Identifier a
   Literal uint64_1`,
	],
	[
		"select 1 as x union all select 'a' format CSV",
		`
SelectWithUnionQuery (children 2)
 ExpressionList (children 2)
  SelectQuery (children 1)
   ExpressionList (children 1)
    Literal uint64_1 (alias x)
  SelectQuery (children 1)
   ExpressionList (children 1)
    Literal 'a'
 Identifier CSV`,
	],
	[
		"select x -> (x, 1.5), [1, 2], f(0.5)(a), * except b from a join b using (id)",
		`
SelectWithUnionQuery (children 1)
 ExpressionList (children 1)
  SelectQuery (children 2)
   ExpressionList (children 4)
    Function lambda (children 1)
     ExpressionList (children 2)
      Function tuple_cast (children 1)
       ExpressionList (children 1)
        Identifier x
      Function tuple_cast (children 1)
       ExpressionList (children 2)
        Identifier x
        Literal float64_1.5
    Literal array_[uint64_1, uint64_2]
    Function f (children 2)
     ExpressionList (children 1)
      Identifier a
     ExpressionList (children 1)
      Literal float64_0.5
    Asterisk (children 1)
     ColumnsTransformerList (children 1)
      ColumnsExceptTransformer (children 1)
       Identifier b
   TablesInSelectQuery (children 2)
    TablesInSelectQueryElement (children 1)
     TableExpression (children 1)
      TableIdentifier a
    TablesInSelectQueryElement (children 2)
     TableExpression (children 1)
      TableIdentifier b
     TableJoin (children 1)
      ExpressionList (children 1)
       Identifier id`,
	],
	[
		"select 1 except select 2",
		`
SelectWithUnionQuery (children 1)
 ExpressionList (children 1)
  SelectIntersectExceptQuery (children 2)
   SelectWithUnionQuery (children 1)
    ExpressionList (children 1)
     SelectQuery (children 1)
      ExpressionList (children 1)
       Literal uint64_1
   SelectQuery (children 1)
    ExpressionList (children 1)
     Literal uint64_2`,
	],
	[
		"create stream s (a int default 1, b string codec(ZSTD(1)), index i a type minmax) engine = Memory settings x = 1",
		`
CreateQuery  s (children 3)
 Identifier s
 Columns definition (children 2)
  ExpressionList (children 2)
   ColumnDeclaration a (children 2)
    DataType int
    Literal uint64_1
   ColumnDeclaration b (children 2)
    DataType string
    Function CODEC (children 1)
     ExpressionList (children 1)
      Function ZSTD (children 1)
       ExpressionList (children 1)
        Literal uint64_1
  ExpressionList (children 1)
   Index (children 2)
    Identifier a
    Function minmax (children 1)
     ExpressionList
 Storage definition (children 2)
  Function Memory
  Set`,
	],
	[
		"create materialized view mv into s as select 1 as a",
		`
CreateQuery  mv (children 2)
 Identifier mv
 SelectWithUnionQuery (children 1)
  ExpressionList (children 1)
   SelectQuery (children 1)
    ExpressionList (children 1)
     Literal uint64_1 (alias a)`,
	],
	[
		"insert into t (a, b) values",
		`
InsertQuery   (children 2)
 Identifier t
 ExpressionList (children 2)
  Identifier a
  Identifier b`,
	],
	[
		"alter stream s add column a int, delete where b",
		`
AlterQuery  s (children 2)
 ExpressionList (children 2)
  AlterCommand ADD_COLUMN (children 1)
   ColumnDeclaration a (children 1)
    DataType int
  AlterCommand DELETE (children 1)
   Identifier b
 Identifier s`,
	],
	[
		"drop stream if exists a.b",
		`
DropQuery a b (children 2)
 Identifier a
 Identifier b`,
	],
	[
		"explain syntax select {p:uint8} from {t:Identifier}",
		`
Explain EXPLAIN SYNTAX (children 1)
 SelectWithUnionQuery (children 1)
  ExpressionList (children 1)
   SelectQuery (children 2)
    ExpressionList (children 1)
     QueryParameter p:uint8
    TablesInSelectQuery (children 1)
     TablesInSelectQueryElement (children 1)
      TableExpression (children 1)
       TableIdentifier  (children 1)
        QueryParameter t:Identifier`,
	],
];

test("trees of statements", () => {
	for (const [query, tree] of trees) {
		const statement = parseStatement(query, { clickhouseCompatible: true });
		separateIntersectExcept(statement);
		normalizeUnions(statement, "ALL");
		assert.equal(`\n${dumpTree(statementTree(statement))}`.trimEnd(), tree);
	}
});

test("equal expressions have the same hash", () => {
	const hash = (sql: string): bigint => treeHash(parseExpression(sql));
	assert.equal(hash("a + 1 AS x"), hash("plus(a, 1)"));
	assert.notEqual(hash("a + 1"), hash("a + 2"));
	assert.notEqual(hash("f(a, b)"), hash("f(a)(b)"));
});

test("limits for the size of a query", () => {
	const statement = parseStatement("SELECT 1 SETTINGS a = 1");
	checkTreeLimits(statement, 4, 6);
	checkTreeLimits(statement, 0, 0);
	assert.throws(() => checkTreeLimits(statement, 3, 0), { codeName: "TOO_DEEP_AST", message: "AST is too deep. Maximum: 3" });
	assert.throws(() => checkTreeLimits(statement, 0, 5), { codeName: "TOO_BIG_AST", message: "AST is too big. Maximum: 5" });
	const long = parseStatement(`SELECT ${Array(100_000).fill("a").join(" + ")}`, { maxSize: 0 });
	assert.throws(() => checkTreeLimits(long, 1000, 0), { codeName: "TOO_DEEP_AST" });
});
