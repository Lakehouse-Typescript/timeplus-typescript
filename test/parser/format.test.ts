import assert from "node:assert/strict";
import { test } from "node:test";
import { formatNode, parseStatement } from "../../src/parser/index.ts";

// All of this is how `proton format` prints the queries.

/** Queries that are printed as they are. */
const same = [
	"WITH 1 AS x, y AS (SELECT 2) SELECT x, * FROM y UNION ALL SELECT 3, 4 UNION DISTINCT (SELECT 5 EXCEPT SELECT 6 INTERSECT SELECT 7)",
	"SELECT window_start, count() FROM hop(t, ts, 1s, 5s) GROUP BY window_start EMIT PERIODIC 2s",
	"SELECT count() FROM t EMIT ON UPDATE WITH BATCH 1s",
	"SELECT count() FROM t EMIT CHANGELOG PERIODIC 1s REPEAT",
	"SELECT count() FROM t EMIT LAST 1h ON PROCTIME",
	"SELECT count() FROM t EMIT TIMEOUT 5s",
	"SELECT * FROM a ARRAY JOIN x AS y, z LEFT ARRAY JOIN w",
	"SELECT * FROM (SELECT 1) AS s, numbers(10), table(st), cluster('c', view(SELECT 1))",
	"SELECT 1 INTO OUTFILE 'a.csv' FORMAT CSV",
	"INSERT INTO t (a, b) SELECT 1, 2",
	"INSERT INTO FUNCTION s3('x') SELECT 1",
	"INSERT INTO t SETTINGS async_insert = 1 FORMAT JSONEachRow",
	"CREATE STREAM s AS t",
	"CREATE EXTERNAL TABLE e SETTINGS type = 'clickhouse'",
	"CREATE DATABASE IF NOT EXISTS d ENGINE = Atomic COMMENT 'x'",
	"CREATE VIEW v AS SELECT 1",
	"CREATE VIEW v AS SELECT {a:int}",
	"CREATE MATERIALIZED VIEW IF NOT EXISTS mv INTO s AS SELECT a FROM t SETTINGS x = 1",
	"CREATE NAMED COLLECTION c AS a = 1, b = 'x' OVERRIDABLE",
	"Alter NAMED COLLECTION c SET a = 1 NOT OVERRIDABLE DELETE b",
	"DROP DATABASE d",
	"DROP VIEW v",
	"DROP DICTIONARY d",
	"DROP FUNCTION IF EXISTS f",
	"DROP FORMAT SCHEMA s",
	"DROP DISK d",
	"DROP STORAGE POLICY p",
	"DROP ALERT a",
	"DROP TASK t",
	"DETACH STREAM s PERMANENTLY",
	"ATTACH STREAM s",
	"TRUNCATE STREAM s",
	"OPTIMIZE STREAM s PARTITION 1 FINAL DEDUPLICATE BY a, b",
	"CHECK TABLE t PARTITION 1",
	"DESCRIBE STREAM (SELECT 1)",
	"SHOW STREAMS FROM d LIKE 'x%' LIMIT 1",
	"SHOW DATABASES",
	"SHOW DICTIONARIES",
	"SHOW FUNCTIONS",
	"SHOW CREATE DATABASE d",
	"SHOW CREATE DICTIONARY d",
	"SHOW CREATE FUNCTION f",
	"SHOW CREATE FORMAT SCHEMA f",
	"SHOW CREATE ALERT a",
	"SHOW CREATE DISK d",
	"SHOW PROCESSLIST",
	"SHOW SETTINGS LIKE 'x'",
	"SHOW CLUSTERS",
	"SHOW DISKS",
	"SHOW FORMAT SCHEMAS",
	"SHOW ALERTS",
	"SHOW TASKS FROM d",
	"EXISTS STREAM s",
	"EXISTS DICTIONARY d",
	"USE d",
	"SET a = 1, b = 'x', param_c = 1",
	"SET a = DEFAULT",
	"EXPLAIN SELECT 1",
	"EXPLAIN AST SELECT 1",
	"EXPLAIN SYNTAX SELECT 1",
	"EXPLAIN PIPELINE graph = 1 SELECT 1",
	"EXPLAIN ESTIMATE SELECT 1",
	"KILL QUERY WHERE query_id = 'x' SYNC",
	"KILL MUTATION WHERE 1 TEST",
	"DELETE FROM t WHERE a = 1 SETTINGS x = 1",
	"WATCH s LIMIT 1",
	"UNSUBSCRIBE TO 'x'",
	"RECOVER FROM 'x'",
	"BEGIN TRANSACTION",
	"COMMIT",
	"ROLLBACK",
	"SET TRANSACTION SNAPSHOT 5",
	"SYSTEM FLUSH LOGS",
	"SYSTEM STOP MERGES s",
	"SYSTEM RELOAD DICTIONARY d",
	"SYSTEM PAUSE MATERIALIZED VIEW v",
	"CREATE USER u NOT IDENTIFIED HOST ANY",
	"CREATE ROLE r SETTINGS a = 1",
	"CREATE QUOTA q KEYED BY user_name FOR INTERVAL 1 hour MAX queries = 10, errors = 1 TO u",
	"CREATE SETTINGS PROFILE p SETTINGS a = 1 MIN 1 MAX 2 CONST, INHERIT q TO u",
	"GRANT SELECT(a, b), INSERT ON db.* TO u WITH GRANT OPTION",
	"GRANT r, s TO u WITH ADMIN OPTION",
	"REVOKE SELECT ON t FROM u",
	"REVOKE GRANT OPTION FOR SELECT ON *.* FROM ALL",
	"SET ROLE r",
	"SET DEFAULT ROLE NONE TO u",
	"DROP USER IF EXISTS u, v",
	"DROP ROW POLICY p ON t",
	"SHOW GRANTS FOR u",
	"SHOW USERS",
	"SHOW ROLES",
	"SHOW CURRENT ROLES",
	"SHOW QUOTAS",
	"SHOW CREATE USER u",
	"SHOW CREATE ROW POLICY p ON t",
	"SHOW ACCESS",
	"SHOW PRIVILEGES",
	"SELECT 1 SETTINGS a = 1, b = 'x', c = 1.5",
	"CREATE STREAM s AS t",
	"SHOW STREAMS NOT ILIKE 'x' LIMIT 2",
	"SHOW STREAMS WHERE a",
	"BACKUP TABLE a AS b TO disk('d', 'x') SETTINGS x = 1",
	"RESTORE DATABASE d FROM file('x')",
	"CREATE QUOTA q FOR RANDOMIZED INTERVAL 1 day NO LIMITS TO ALL",
];

const changed: readonly (readonly [query: string, printed: string])[] = [
	[
		"select a, b as c, t.* from db.t as t final sample 1/10 offset 1/2 prewhere a where b = 1 and not c or d group by a, b with totals having count() > 1 order by a desc nulls first, b with fill from 1 to 10 step 2 limit 2, 10 settings max_threads = 1 format CSV",
		"SELECT a, b AS c, t.* FROM db.t AS t FINAL SAMPLE 1 / 10 OFFSET 1 / 2 PREWHERE a WHERE ((b = 1) AND (NOT c)) OR d GROUP BY a, b WITH TOTALS HAVING count() > 1 ORDER BY a DESC NULLS FIRST, b ASC WITH FILL FROM 1 TO 10 STEP 2 LIMIT 2, 10 SETTINGS max_threads = 1 FORMAT CSV",
	],
	["select top 3 a from t partition by b", "SELECT a FROM t PARTITION BY b LIMIT 3"],
	[
		"select a from t shuffle by b window w as (partition by a order by b rows between 1 preceding and unbounded following), v as (w)",
		"SELECT a FROM t SHUFFLE BY b WINDOW\n  w AS (PARTITION BY a ORDER BY b ASC ROWS BETWEEN 1 PRECEDING AND UNBOUNDED FOLLOWING), v AS (w)",
	],
	[
		"select sum(a) over (partition by b order by c range between unbounded preceding and current row), rank() over w from t",
		"SELECT sum(a) OVER (PARTITION BY b ORDER BY c ASC RANGE BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW), rank() OVER w FROM t",
	],
	[
		"select window_start, count() from tumble(t, 5s) group by window_start emit stream after watermark with delay 3s and timeout 1m",
		"SELECT window_start, count() FROM tumble(t, 5s) GROUP BY window_start EMIT STREAM AFTER WINDOW CLOSE WITH DELAY 3s AND TIMEOUT 1m",
	],
	[
		"select * from a join b on a.id = b.id left any join c using (id, x) asof join d on a.id = d.id and a.t < d.t cross join e, f",
		"SELECT * FROM a INNER JOIN b ON a.id = b.id ANY LEFT JOIN c USING (id, x) ASOF INNER JOIN d ON (a.id = d.id) AND (a.t < d.t) CROSS JOIN e, f",
	],
	[
		"select a[1], a.1, a.b.c, (a, 1).2, -a, - -1, not a, a is null, a is not null, a between 1 and 2, a not between 1 and 2 from t",
		"SELECT a[1], a.1, a.b.c, (a, 1).2, -a, -(-1), NOT a, a IS NULL, a IS NOT NULL, (a >= 1) AND (a <= 2), (a < 1) OR (a > 2) FROM t",
	],
	[
		"select a in (1, 2), a not in (select 1), a global in t, exists(select 1), (a, b) in ((1, 2)), a in (1), a in tuple(1) from t",
		"SELECT a IN (1, 2), a NOT IN (SELECT 1), a GLOBAL IN (t), exists((SELECT 1)), (a, b) IN tuple_cast((1, 2)), a IN (1), a IN tuple(1) FROM t",
	],
	[
		"select cast(a as int), cast(a, 'int'), a::int, 1::decimal(10, 2), '1'::uint8, [1, 2]::array(uint8), -1::int8 from t",
		"SELECT cast(a, 'int'), cast(a, 'int'), cast(a, 'int'), cast('1', 'decimal(10, 2)'), cast('1', 'uint8'), cast('[1, 2]', 'array(uint8)'), cast('-1', 'int8') FROM t",
	],
	[
		"select case when a then 1 when b then 2 else 3 end, case a when 1 then 'x' end, a ? b : c, if(a, b, c) from t",
		"SELECT multi_if(a, 1, b, 2, 3), case_with_expression(a, 1, 'x', NULL), if(a, b, c), if(a, b, c) FROM t",
	],
	[
		"select 1, -1, 1.5, 1e100, 0xff, 0b101, 1_000, inf, -inf, nan, null, true, 'it''s', 'a\\n\\t\\\\\\0', 18446744073709551616, -9223372036854775808",
		"SELECT 1, -1, 1.5, 1e100, 255, 5, 1000, inf, -inf, nan, NULL, true, 'it\\'s', 'a\\n\\t\\\\\\0', 18446744073709552000., -9223372036854775808",
	],
	[
		"select trim(both ' ' from a), ltrim(a), substring(a from 1 for 2), position('a' in b), date_add(day, 1, a), date_diff(day, a, b) from t",
		"SELECT replace_regexp_all(a, concat('^[', regexp_quote_meta(' '), ']+|[', regexp_quote_meta(' '), ']+$'), ''), trim_left(a), substring(a, 1, 2), position(b, 'a'), a + to_interval_day(1), date_diff('day', a, b) FROM t",
	],
	[
		"select count(*), count(distinct a), quantile(0.5)(a), sum(a) filter (where b), group_array(3)(a) from t",
		"SELECT count(*), count_distinct(a), quantile(0.5)(a), sum_if(a, b), group_array(3)(a) FROM t",
	],
	[
		'select raw:a.b, raw:a::int, {p:uint8}, {t:Identifier}, {t:Identifier}.a, `quoted name`, "double", `from`, @@version from t',
		"SELECT raw:a.b, cast(json_value(raw, '$.`a`'), 'int'), {p:uint8}, {t:Identifier}, {t:Identifier}.a, `quoted name`, double, from, global_variable('version') AS `@@version` FROM t",
	],
	["select `a``b`, `1x`, a1, _x, `select`, `Ünï`", "SELECT `a\\`b`, `1x`, a1, _x, select, `Ünï`"],
	["insert into db.t (* except (a)) values", "INSERT INTO db.t (* EXCEPT a) FORMAT Values"],
	["insert into t from infile 'a.csv' compression 'gz' format CSV", "INSERT INTO t FROM INFILE a.csv COMPRESSION gz FORMAT CSV"],
	[
		"create external stream e (a string) settings type = 'kafka', brokers = 'x', topic = 'y'",
		"CREATE EXTERNAL STREAM e (`a` string) SETTINGS type = 'kafka', brokers = 'x', topic = 'y'",
	],
	["create random stream r (a int default rand()) settings eps = 1", "CREATE RANDOM STREAM r (`a` int DEFAULT rand()) SETTINGS eps = 1"],
	[
		"create stream s (a int) ttl to_datetime(_tp_time) + interval 7 day settings logstore_retention_ms = 1",
		"CREATE STREAM s (`a` int) TTL to_datetime(_tp_time) + INTERVAL 7 DAY SETTINGS logstore_retention_ms = 1",
	],
	["create or replace view v (a int) as select 1", "CREATE OR REPLACE VIEW v (`a` int) AS SELECT 1"],
	[
		"create dictionary d (id uint64 default 0 expression x hierarchical injective is_object_id, b string) primary key id source(timeplus(stream 't' user 'u')) lifetime(min 1 max 2) layout(hashed()) range(min a max b) settings(x = 1) comment 'c'",
		"CREATE DICTIONARY d (`id` uint64 DEFAULT 0 EXPRESSION x HIERARCHICAL INJECTIVE IS_OBJECT_ID, `b` string) PRIMARY KEY id SOURCE(TIMEPLUS(STREAM 't' USER 'u')) LIFETIME(MIN 1 MAX 2) LAYOUT(HASHED()) RANGE(MIN a MAX b) SETTINGS(x = 1) COMMENT 'c'",
	],
	["create function f as (x, y) -> x + y", "CREATE FUNCTION f AS (x, y) -> (x + y)"],
	[
		"create or replace function f(a int, b string) returns int language javascript as $$ function f(a, b) { return a } $$ settings x = 1",
		"CREATE OR REPLACE FUNCTION f(a int, b string) RETURNS int LANGUAGE JAVASCRIPT AS $$\n function f(a, b) { return a } \n$$ SETTINGS x = 1",
	],
	[
		"create aggregate function f(a int) returns int language javascript as 'x'",
		"CREATE AGGREGATE FUNCTION f(a int) RETURNS int LANGUAGE JAVASCRIPT AS $$\nx\n$$",
	],
	[
		"create format schema if not exists s as 'message A {}' type Protobuf",
		"CREATE FORMAT SCHEMA IF NOT EXISTS s AS\n$$\nmessage A {}\n$$\nTYPE Protobuf",
	],
	["create disk d disk(type = 's3', path = '/x')", "CREATE DISK d AS disk(type = 's3', path = '/x')"],
	["create storage policy p as 'x'", "CREATE STORAGE POLICY p AS\n$$\nx\n$$\n"],
	[
		"create alert a batch 10 events with timeout 5s limit 1 alerts per 10s call f as select 1",
		"CREATE ALERT a\nBATCH 10 EVENTS WITH TIMEOUT 5s\nLIMIT 1 ALERT PER 10s\nCALL f\nAS SELECT 1",
	],
	["create task t schedule 5m timeout 1m into s as select 1", "CREATE TASK t\nSCHEDULE 5m\nTIMEOUT 1m\nINTO s\nAS \n  select 1"],
	[
		"alter stream s drop partition 1, detach partition id 'x', attach partition all, freeze partition (1, 2) with name 'n', fetch partition 1 from 'x', move partition 1 to disk 'd', replace partition 1 from t",
		"ALTER STREAM s\n  DROP PARTITION 1,\n  DETACH PARTITION ID 'x',\n  ATTACH PARTITION ALL,\n  FREEZE PARTITION (1, 2) WITH NAME 'n',\n  FETCH PARTITION 1 FROM 'x',\n  MOVE PARTITION 1 TO DISK 'd',\n  REPLACE PARTITION 1 FROM t",
	],
	["alter view v modify query select 1", "ALTER VIEW v\n  MODIFY QUERY  SELECT 1"],
	["alter view v modify setting a = 1", "ALTER VIEW v\n  MODIFY SETTING a = 1"],
	["alter database d modify setting a = 1", "ALTER DATABASE d\n  MODIFY SETTING a = 1"],
	["drop stream if exists db.s sync", "DROP STREAM IF EXISTS db.s NO DELAY"],
	["drop named collection if exists c", "DROP NAMED COLLECTION c"],
	["rename stream a to b, c to d", "RENAME TABLE a TO b, c TO d"],
	["describe t settings x = 1", "DESCRIBE STREAM t SETTINGS x = 1"],
	["desc numbers(1)", "DESCRIBE STREAM numbers(1)"],
	["show create s", "SHOW CREATE STREAM s"],
	["show storage policies", "SHOW STORAGE POLICIES "],
	["explain plan actions = 1, indexes = 1 select 1", "EXPLAIN actions = 1, indexes = 1 SELECT 1"],
	["subscribe to select a from t", "SELECT a FROM t"],
	["system set log level debug", "SYSTEM SET LOG LEVEL 'debug'"],
	[
		"create user if not exists u identified with sha256_password by 'x' host ip '::1', name 'n', like 'y', local default role r, s settings a = 1 min 0 max 2 readonly, profile 'p' default database d grantees any except v",
		"CREATE USER IF NOT EXISTS u IDENTIFIED WITH sha256_hash BY '2D711642B726B04401627CA9FBAC32F5C8530FB1903CC4DB02258717921A4881' HOST LOCAL, NAME 'n', LIKE 'y' DEFAULT DATABASE d DEFAULT ROLE r, s SETTINGS a = 1 MIN 0 MAX 2 CONST, PROFILE p GRANTEES ANY EXCEPT v",
	],
	[
		"create user u identified by 'x'",
		"CREATE USER u IDENTIFIED WITH sha256_hash BY '2D711642B726B04401627CA9FBAC32F5C8530FB1903CC4DB02258717921A4881'",
	],
	["alter user u rename to v default role all except r", "ALTER USER u RENAME TO 'v' DEFAULT ROLE ALL EXCEPT r"],
	[
		"create row policy p on db.t for select using a = 1 as restrictive to all except u",
		"CREATE ROW POLICY p ON db.t AS restrictive FOR SELECT USING a = 1 TO ALL EXCEPT u",
	],
	["grant all on *.* to u with replace option", "REPLACE GRANT ALL ON *.* TO u"],
	["show quota", "SHOW CURRENT QUOTA"],
	["show policies on t", "SHOW ROW POLICIES ON t"],
	["select distinct on (a) a, b from t order by a limit 3", "SELECT a, b FROM t ORDER BY a ASC LIMIT 1 BY a LIMIT 3"],
	[
		"select a like 'x%', a not ilike 'y', a || b || c, a and b and c or d, a % b, a div b, a mod b, a is not distinct from b from t",
		"SELECT a LIKE 'x%', a NOT ILIKE 'y', concat(a, b, c), (a AND b AND c) OR d, a % b, int_div(a, b), a % b, is_not_distinct_from(a, b) FROM t",
	],
	[
		"select x -> x + 1, (x, y) -> x * y, array_map(x -> (x, 1), [1, 2]), tuple(1), (1, 'a'), [1, 'a'], map('a', 1) from t",
		"SELECT x -> (x + 1), (x, y) -> (x * y), array_map(x -> (x, 1), [1, 2]), tuple(1), (1, 'a'), [1, 'a'], map('a', 1) FROM t",
	],
	[
		"select interval 1 day, interval '1' day, 5s, -3h, now() + 1d, date '2020-01-01', timestamp '2020-01-01 00:00:00', extract(year from a) from t",
		"SELECT INTERVAL 1 DAY, to_interval_day('1'), 5s, -3h, now() + 1d, to_date('2020-01-01'), to_datetime('2020-01-01 00:00:00'), to_year(a) FROM t",
	],
	[
		"select * except (a, b) replace (c + 1 as c) apply(sum) apply(x -> x + 1), columns('a.*'), columns('b') except a, tuple(1, 2).* from t",
		"SELECT * EXCEPT (a, b) REPLACE c + 1 AS c APPLY sum APPLY x -> (x + 1), COLUMNS('a.*'), COLUMNS('b') EXCEPT a, tuple(1, 2).* FROM t",
	],
	[
		"create stream if not exists db.s (a int, b string default 'x', c int materialized a + 1, d int alias a, f nullable(string) codec(ZSTD(1), LZ4), h int comment 'text', g string ttl t + interval 1 day, index i a type minmax granularity 2, constraint k check a > 0, primary key a) engine = MergeTree partition by a order by (a, b) sample by a ttl t + interval 1 day delete where a, t to disk 'x' settings x = 1 comment 'hi'",
		"CREATE STREAM IF NOT EXISTS db.s (`a` int, `b` string DEFAULT 'x', `c` int MATERIALIZED a + 1, `d` int ALIAS a, `f` nullable(string) CODEC(ZSTD(1), LZ4), `h` int COMMENT 'text', `g` string TTL t + INTERVAL 1 DAY, INDEX i a TYPE minmax GRANULARITY 2, CONSTRAINT k CHECK a > 0) ENGINE = MergeTree PARTITION BY a PRIMARY KEY a ORDER BY (a, b) SAMPLE BY a TTL t + INTERVAL 1 DAY WHERE a, t TO DISK 'x' SETTINGS x = 1 COMMENT 'hi'",
	],
	["create stream s (a int) as select 1", "CREATE STREAM s (`a` int) AS SELECT 1"],
	[
		"alter stream s add column a int, add column if not exists b int, drop column if exists c, modify column d string default 'x' codec(LZ4), rename column a to b, comment column a 'x', clear column a in partition 1",
		"ALTER STREAM s\n  ADD COLUMN `a` int,\n  ADD COLUMN IF NOT EXISTS `b` int,\n  DROP COLUMN IF EXISTS c,\n  MODIFY COLUMN `d` string DEFAULT 'x' CODEC(LZ4),\n  RENAME COLUMN a TO b,\n  COMMENT COLUMN a 'x',\n  CLEAR COLUMN a IN PARTITION 1",
	],
	[
		"alter stream s update a = 1, b = 2 where c, delete where d, add index i a type minmax granularity 1, drop index i, add constraint c check a, drop constraint c",
		"ALTER STREAM s\n  UPDATE a = 1, b = 2 WHERE c,\n  DELETE WHERE d,\n  ADD INDEX i a TYPE minmax GRANULARITY 1,\n  DROP INDEX i,\n  ADD CONSTRAINT c CHECK a,\n  DROP CONSTRAINT c",
	],
	["create row policy p on t using 1", "CREATE ROW POLICY p ON t FOR SELECT USING 1"],
];

const inLines: readonly (readonly [query: string, lines: string])[] = [
	[
		"select a, b as c, (select 1) from db.t as t left join (select 2 as x, 3) as u on t.a = u.x and 1 prewhere a where b = 1 group by a, b with totals having count() > 1 window w as (order by a) order by a desc, b limit 1 by a limit 2, 10 emit periodic 1s settings max_threads = 1, x = 2 format CSV",
		`SELECT
  a, b AS c, (
    SELECT
      1
  )
FROM
  db.t AS t
LEFT JOIN (
    SELECT
      2 AS x, 3
  ) AS u ON (t.a = u.x) AND 1
PREWHERE
  a
WHERE
  b = 1
GROUP BY
  a, b
    WITH TOTALS
HAVING
  count() > 1
WINDOW
  w AS (ORDER BY a ASC)
ORDER BY
  a DESC, b ASC
LIMIT 1 BY
  a
LIMIT 2, 10
EMIT PERIODIC 1s
SETTINGS
  max_threads = 1, x = 2
FORMAT CSV`,
	],
	[
		"with 1 as x, y as (select 2) select x union all (select 5 except select 6) into outfile 'x'",
		`WITH 1 AS x, y AS
  (
    SELECT
      2
  )
SELECT
  x
UNION ALL
(
  SELECT
    5
  EXCEPT
  SELECT
    6
)
INTO OUTFILE 'x'`,
	],
	[
		"select a in (select 1, 2), array_map(x -> (x, 1), [1, 2]), case when a then 1 else 2 end from a array join x as y",
		`SELECT
  a IN (
    SELECT
      1, 2
  ), array_map(x -> (x, 1), [1, 2]), multi_if(a, 1, 2)
FROM
  a
ARRAY JOIN x AS y`,
	],
	[
		"create stream s (a int default 1 comment 'x', b string, index i a type minmax granularity 1) engine = MergeTree partition by a order by b settings x = 1",
		`CREATE STREAM s
(
  \`a\` int DEFAULT 1 COMMENT 'x',
  \`b\` string,
  INDEX i a TYPE minmax GRANULARITY 1
)
ENGINE = MergeTree
PARTITION BY a
ORDER BY b
SETTINGS x = 1`,
	],
	[
		"create materialized view mv into s as select a from t",
		`CREATE MATERIALIZED VIEW mv INTO s AS
SELECT
  a
FROM
  t`,
	],
	[
		"create dictionary d (id uint64, b string default 'x') primary key id source(timeplus(stream 't' user 'u')) lifetime(min 1 max 2) layout(hashed())",
		`CREATE DICTIONARY d
(
  \`id\` uint64,
  \`b\` string DEFAULT 'x'
)
PRIMARY KEY id
SOURCE(TIMEPLUS(STREAM 't' USER 'u'))
LIFETIME(MIN 1 MAX 2)
LAYOUT(HASHED())`,
	],
	[
		"alter stream s add column a int, drop column b, update a = 1 where b",
		`ALTER STREAM s
  ADD COLUMN \`a\` int,
  DROP COLUMN b,
  UPDATE a = 1 WHERE b`,
	],
	[
		"explain plan actions = 1 select 1",
		`EXPLAIN actions = 1
SELECT
  1`,
	],
	[
		"insert into t (a, b) select 1, 2",
		`INSERT INTO t (a, b) SELECT
  1, 2`,
	],
];

test("queries in one line", () => {
	for (const query of same) assert.equal(formatNode(parseStatement(query)), query);
	for (const [query, printed] of changed) assert.equal(formatNode(parseStatement(query)), printed);
});

test("queries in several lines", () => {
	for (const [query, lines] of inLines) assert.equal(formatNode(parseStatement(query), { multiline: true }), lines);
});
