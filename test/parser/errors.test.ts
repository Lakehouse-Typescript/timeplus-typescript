import assert from "node:assert/strict";
import { test } from "node:test";
import { DbError } from "../../src/common/errors.ts";
import { parseStatement } from "../../src/parser/index.ts";

/** What a real server says about wrong queries. */
const wrong: readonly (readonly [query: string, codeName: string, message: string])[] = [
	[
		"selec 1",
		"SYNTAX_ERROR",
		"Syntax error: failed at position 1 ('selec'): selec 1. Expected one of: Query, Query with output, EXPLAIN, SELECT query, possibly with UNION, list of union elements, SELECT query, subquery, possibly with UNION, SELECT subquery, SELECT query, WITH, SELECT, SUBSCRIBE TO SELECT query, possibly with UNION, SUBSCRIBE, UNSUBSCRIBE FROM SELECT query, possibly with UNION SETTINGS query_id=uuid, UNSUBSCRIBE, RECOVER FROM SELECT query, possibly with UNION SETTINGS query_id=uuid, RECOVER, SHOW CREATE QUOTA query, SHOW CREATE, SHOW CREATE FORMAT SCHEMA query, SHOW, SHOW CREATE ALERT query, SHOW CREATE FUNCTION query, SHOW CREATE TASK query, SHOW CREATE DISK query, SHOW FUNCTIONS query, SHOW DISKS [[NOT] [I]LIKE 'str'] [LIMIT expr], SHOW STORAGE POLICIES [[NOT] [I]LIKE 'str'] [LIMIT expr], SHOW [TEMPORARY] TABLES|DATABASES|CLUSTERS|CLUSTER 'name' [[NOT] [I]LIKE 'str'] [LIMIT expr], EXISTS or SHOW CREATE query, EXISTS, DESCRIBE FILESYSTEM CACHE query, DESCRIBE, DESC, DESCRIBE query, SHOW PROCESSLIST query, SHOW PROCESSLIST, CREATE STREAM or ATTACH STREAM query, CREATE, ATTACH, CREATE EXTERNAL TABLE query, CREATE DATABASE query, CREATE VIEW query, CREATE DICTIONARY, CREATE MATERIALIZED VIEW query, ALTER query, ALTER STREAM, ALTER INPUT, ALTER VIEW, ALTER DATABASE, RENAME query, RENAME STREAM, DROP query, DROP, DETACH, TRUNCATE, DROP EXTERNAL TABLE query, CHECK TABLE, KILL QUERY query, KILL, OPTIMIZE query, OPTIMIZE STREAM, WATCH query, WATCH, SHOW FORMAT SCHEMAS query, SHOW ALERTS query, SHOW TASKS query, SHOW ACCESS query, SHOW ACCESS, ShowAccessEntitiesQuery, SHOW GRANTS query, SHOW GRANTS, SHOW PRIVILEGES query, SHOW PRIVILEGES, INSERT query, INSERT INTO, USE query, USE, SET ROLE or SET DEFAULT ROLE query, SET ROLE DEFAULT, SET ROLE, SET DEFAULT ROLE, SET query, SET, SYSTEM query, SYSTEM, CREATE USER or ALTER USER query, ALTER USER, CREATE USER, CREATE ROLE or ALTER ROLE query, ALTER ROLE, CREATE ROLE, CREATE QUOTA or ALTER QUOTA query, ALTER QUOTA, CREATE QUOTA, CREATE ROW POLICY or ALTER ROW POLICY query, ALTER POLICY, ALTER ROW POLICY, CREATE POLICY, CREATE ROW POLICY, CREATE SETTINGS PROFILE or ALTER SETTINGS PROFILE query, ALTER SETTINGS PROFILE, ALTER PROFILE, CREATE SETTINGS PROFILE, CREATE PROFILE, CREATE FUNCTION query, CREATE FORMAT SCHEMA query, DROP FORMAT SCHEMA query, CREATE DISK query, DROP Disk query, CREATE STORAGE POLICY query, CREATE ALERT query, DROP ALERT query, CREATE TASK query, DROP TASK query, DROP FUNCTION query, CREATE NAMED COLLECTION, CREATE, DROP NAMED COLLECTION query, Alter NAMED COLLECTION query, ALTER, DROP access entity query, GRANT or REVOKE query, REVOKE, GRANT, EXTERNAL DDL query, EXTERNAL DDL FROM, TCL query, BEGIN TRANSACTION, COMMIT, ROLLBACK, SET TRANSACTION SNAPSHOT, Delete query, DELETE, BACKUP or RESTORE query, BACKUP, RESTORE",
	],
	[
		"select 1 1",
		"SYNTAX_ERROR",
		"Syntax error: failed at position 10 ('1'): 1. Expected one of: OR, AND, IS NOT DISTINCT FROM, IS NULL, IS NOT NULL, BETWEEN, NOT BETWEEN, LIKE, ILIKE, NOT LIKE, NOT ILIKE, REGEXP, IN, NOT IN, GLOBAL IN, GLOBAL NOT IN, MOD, DIV, AS, identifier, FROM, WHERE, PARTITION BY, SHUFFLE BY, GROUP BY, WITH, HAVING, WINDOW, ORDER BY, LIMIT, EMIT, SETTINGS, UNION, FORMAT, SETTINGS, end of query",
	],
	["select (1", "SYNTAX_ERROR", "Syntax error: failed at position 8 ('('): (1. Unmatched parentheses: ("],
	["select 1)", "SYNTAX_ERROR", "Syntax error: failed at position 9 (')'): ). Unmatched parentheses: )"],
	["select [1, 2", "SYNTAX_ERROR", "Syntax error: failed at position 8 ('['): [1, 2. Unmatched parentheses: ["],
	["select [1)", "SYNTAX_ERROR", "Syntax error: failed at position 8 ('['): [1). Unmatched parentheses: [)"],
	["select 'abc", "SYNTAX_ERROR", "Syntax error: failed at position 8 (''abc'): 'abc. Single quoted string is not closed: ''abc'"],
	["select `abc", "SYNTAX_ERROR", "Syntax error: failed at position 8 ('`abc'): `abc. Back quoted string is not closed: '`abc'"],
	["select 1 /* x", "SYNTAX_ERROR", "Syntax error: failed at position 10 ('/* x'): /* x. Multiline comment is not closed: '/* x'"],
	["select 1 !", "SYNTAX_ERROR", "Syntax error: failed at position 10 ('!'): !. Exclamation mark can only occur in != operator: '!'"],
	["select 1 | 2", "SYNTAX_ERROR", "Syntax error: failed at position 10 ('|'): | 2. Pipe symbol could only occur in || operator: '|'"],
	[
		"select",
		"SYNTAX_ERROR",
		"Syntax error: failed at position 7 (end of query): . Expected one of: ALL, DISTINCT ON, DISTINCT, TOP, not empty list of expressions, list of expressions, list of elements, expression with optional alias, element of expression with optional alias, lambda expression",
	],
	["", "SYNTAX_ERROR", "Empty query"],
	[";", "SYNTAX_ERROR", "Empty query"],
	["-- nothing", "SYNTAX_ERROR", "Empty query"],
	[
		"select a from",
		"SYNTAX_ERROR",
		"Syntax error: failed at position 14 (end of query): . Expected one of: table, table function, subquery or list of joined tables, table or subquery or table function, element of expression with optional alias, SELECT subquery, function, VIEW, compound identifier, identifier",
	],
	[
		"select a from t where",
		"SYNTAX_ERROR",
		"Syntax error: failed at position 22 (end of query): . Expected one of: expression with optional alias, element of expression with optional alias, lambda expression",
	],
	[
		"select a,, b from t",
		"SYNTAX_ERROR",
		"Syntax error: failed at position 10 (','): , b from t. Expected one of: expression with optional alias, element of expression with optional alias, lambda expression, end of query",
	],
	[
		"select 1\nfrom t\nwhere a =",
		"SYNTAX_ERROR",
		"Syntax error: failed at position 26 (end of query) (line 3, col 10): . Expected one of: token sequence, Dot, token, OR, AND, IS NOT DISTINCT FROM, IS NULL, IS NOT NULL, BETWEEN, NOT BETWEEN",
	],
	[
		"select 1; select 2",
		"SYNTAX_ERROR",
		"Syntax error (Multi-statements are not allowed): failed at position 9 (end of query): ; select 2. ",
	],
	[
		"create stream",
		"SYNTAX_ERROR",
		"Syntax error: failed at position 14 (end of query): . Expected one of: IF NOT EXISTS, compound identifier, identifier",
	],
	[
		"create stream t (a)",
		"SYNTAX_ERROR",
		"Syntax error: failed at position 19 (')'): ). Expected one of: DEFAULT, MATERIALIZED, ALIAS, data type, identifier",
	],
	["insert into", "SYNTAX_ERROR", "Syntax error: failed at position 12 (end of query): . Expected one of: TABLE, FUNCTION, identifier"],
	["insert into t (a, b", "SYNTAX_ERROR", "Syntax error: failed at position 15 ('('): (a, b. Unmatched parentheses: ("],
	[
		"alter stream t add",
		"SYNTAX_ERROR",
		"Syntax error: failed at position 19 (end of query): . Expected one of: COLUMN, INDEX, CONSTRAINT",
	],
	[
		"drop",
		"SYNTAX_ERROR",
		"Syntax error: failed at position 5 (end of query): . Expected one of: VIEW, STREAM, EXTERNAL TABLE, FORMAT SCHEMA, DISK, STORAGE POLICY, ALERT, TASK, FUNCTION, NAMED COLLECTION, USER, ROLE, QUOTA",
	],
	[
		"show",
		"SYNTAX_ERROR",
		"Syntax error: failed at position 5 (end of query): . Expected one of: CREATE, CREATE, FUNCTIONS, DISKS, STORAGE POLICIES, FILESYSTEM CACHES, CLUSTERS, CLUSTER, CHANGED, SETTINGS, INPUTS, TABLES, STREAMS, VIEWS, PROCESSLIST, FORMAT SCHEMAS, ALERTS, TASKS, ACCESS, USERS, ROLES, QUOTAS, CURRENT ROLES, ENABLED ROLES, CURRENT QUOTA, QUOTA, GRANTS, PRIVILEGES",
	],
	[
		"select 1 as window_start",
		"SYNTAX_ERROR",
		"The identifier name 'window_start' is reserved and cannot be used as an alias. Please choose a different name.",
	],
	["select top 1 a from t limit 2", "TOP_AND_LIMIT_TOGETHER", "Can not use TOP and LIMIT together"],
	["select a from t limit 1 with ties", "WITH_TIES_WITHOUT_ORDER_BY", "Can not use WITH TIES without ORDER BY"],
	[
		"select * from a join b",
		"SYNTAX_ERROR",
		"Syntax error: failed at position 23 (end of query): . Expected one of: token sequence, Dot, token, UUID, AS, identifier, FINAL, SAMPLE, USING, ON, end of query",
	],
	["select a from t partition by a shuffle by b", "SYNTAX_ERROR", "'PARTITION BY' and 'SHUFFLE BY' shall not be used together"],
	["select f(1, 2 from t", "SYNTAX_ERROR", "Syntax error: failed at position 9 ('('): (1, 2 from t. Unmatched parentheses: ("],
	["select case when 1 then 2", "SYNTAX_ERROR", "Syntax error: failed at position 26 (end of query): . Expected end of query"],
	["select 1::", "SYNTAX_ERROR", "Syntax error: failed at position 11 (end of query): . Expected one of: data type, identifier"],
	[
		"select interval 1",
		"SYNTAX_ERROR",
		"Syntax error: failed at position 18 (end of query): . Expected one of: AS, NANOSECOND, SQL_TSI_NANOSECOND, NS, MICROSECOND, SQL_TSI_MICROSECOND, MCS, MILLISECOND, SQL_TSI_MILLISECOND, MS, SECOND, SQL_TSI_SECOND, SS, S, MINUTE, SQL_TSI_MINUTE, MI, N, HOUR, SQL_TSI_HOUR, HH, DAY, SQL_TSI_DAY, DD, D, WEEK, SQL_TSI_WEEK, WK, WW, MONTH, SQL_TSI_MONTH, MM, M, QUARTER, SQL_TSI_QUARTER, QQ, Q, YEAR, SQL_TSI_YEAR, YYYY, YY, end of query",
	],
	["select x -> ", "SYNTAX_ERROR", "Syntax error: failed at position 13 (end of query): . Expected one of: token sequence, Dot, token"],
	[
		"select {a:}",
		"SYNTAX_ERROR",
		"Syntax error: failed at position 11 ('}'): }. Expected one of: substitution type (identifier), data type, identifier, substitution type",
	],
	[
		"select 12abc34 5",
		"SYNTAX_ERROR",
		"Syntax error: failed at position 16 ('5'): 5. Expected one of: token sequence, Dot, token, OR, AND, IS NOT DISTINCT FROM, IS NULL, IS NOT NULL, BETWEEN, NOT BETWEEN, LIKE, ILIKE, NOT LIKE, NOT ILIKE, REGEXP, IN, NOT IN, GLOBAL IN, GLOBAL NOT IN, MOD, DIV, AS, identifier, FROM, WHERE, PARTITION BY, SHUFFLE BY, GROUP BY, WITH, HAVING, WINDOW, ORDER BY, LIMIT, EMIT, SETTINGS, UNION, FORMAT, SETTINGS, end of query",
	],
	[
		"select 0b12",
		"SYNTAX_ERROR",
		"Syntax error: failed at position 12 (end of query): . Expected one of: ALL, DISTINCT ON, DISTINCT, TOP, not empty list of expressions, list of expressions, list of elements, expression with optional alias, element of expression with optional alias, lambda expression, CAST operator, interval alias expression, NOT, INTERVAL, CASE, DATE, TIMESTAMP, tuple_cast, collection of literals, array_cast, number, literal, NULL, bool, true, false, string literal, asterisk, qualified asterisk, compound identifier, identifier, COLUMNS matcher, COLUMNS, qualified COLUMNS matcher, function name, substitution, MySQL-style global variable",
	],
	["grant select on x", "SYNTAX_ERROR", "Syntax error: failed at position 18 (end of query): . Expected one of: token, Dot, TO"],
	[
		"create user",
		"SYNTAX_ERROR",
		"Syntax error: failed at position 12 (end of query): . Expected one of: IF NOT EXISTS, UserNamesWithHost, identifier, string literal",
	],
	["set a", "SYNTAX_ERROR", "Syntax error: failed at position 6 (end of query): . Expected one of: token sequence, Dot, token, Equals"],
	["kill query", "SYNTAX_ERROR", "Syntax error: failed at position 11 (end of query): . Expected WHERE"],
	[
		"explain ast",
		"SYNTAX_ERROR",
		"Syntax error: failed at position 12 (end of query): . Expected one of: SET query, compound identifier, identifier, Query, Query with output, EXPLAIN, SELECT query, possibly with UNION, list of union elements, SELECT query, subquery, possibly with UNION, SELECT subquery, SELECT query, WITH, SELECT, SUBSCRIBE TO SELECT query, possibly with UNION, SUBSCRIBE, UNSUBSCRIBE FROM SELECT query, possibly with UNION SETTINGS query_id=uuid, UNSUBSCRIBE, RECOVER FROM SELECT query, possibly with UNION SETTINGS query_id=uuid, RECOVER, SHOW CREATE QUOTA query, SHOW CREATE, SHOW CREATE FORMAT SCHEMA query, SHOW, SHOW CREATE ALERT query, SHOW CREATE FUNCTION query, SHOW CREATE TASK query, SHOW CREATE DISK query, SHOW FUNCTIONS query, SHOW DISKS [[NOT] [I]LIKE 'str'] [LIMIT expr], SHOW STORAGE POLICIES [[NOT] [I]LIKE 'str'] [LIMIT expr], SHOW [TEMPORARY] TABLES|DATABASES|CLUSTERS|CLUSTER 'name' [[NOT] [I]LIKE 'str'] [LIMIT expr], EXISTS or SHOW CREATE query, EXISTS, DESCRIBE FILESYSTEM CACHE query, DESCRIBE, DESC, DESCRIBE query, SHOW PROCESSLIST query, SHOW PROCESSLIST, CREATE STREAM or ATTACH STREAM query, CREATE, ATTACH, CREATE EXTERNAL TABLE query, CREATE DATABASE query, CREATE VIEW query, CREATE DICTIONARY, CREATE MATERIALIZED VIEW query, ALTER query, ALTER STREAM, ALTER INPUT, ALTER VIEW, ALTER DATABASE, RENAME query, RENAME STREAM, DROP query, DROP, DETACH, TRUNCATE, DROP EXTERNAL TABLE query, CHECK TABLE, KILL QUERY query, KILL, OPTIMIZE query, OPTIMIZE STREAM, WATCH query, WATCH, SHOW FORMAT SCHEMAS query, SHOW ALERTS query, SHOW TASKS query, SHOW ACCESS query, SHOW ACCESS, ShowAccessEntitiesQuery, SHOW GRANTS query, SHOW GRANTS, SHOW PRIVILEGES query, SHOW PRIVILEGES, INSERT query, INSERT INTO, USE query, USE, SET ROLE or SET DEFAULT ROLE query, SET ROLE DEFAULT, SET ROLE, SET DEFAULT ROLE, SET, SYSTEM query, SYSTEM, CREATE USER or ALTER USER query, ALTER USER, CREATE USER, CREATE ROLE or ALTER ROLE query, ALTER ROLE, CREATE ROLE, CREATE QUOTA or ALTER QUOTA query, ALTER QUOTA, CREATE QUOTA, CREATE ROW POLICY or ALTER ROW POLICY query, CREATE SETTINGS PROFILE or ALTER SETTINGS PROFILE query, CREATE FUNCTION query, CREATE FORMAT SCHEMA query, DROP FORMAT SCHEMA query, CREATE DISK query, DROP Disk query, CREATE STORAGE POLICY query, CREATE ALERT query, DROP ALERT query, CREATE TASK query, DROP TASK query, DROP FUNCTION query, CREATE NAMED COLLECTION, CREATE, DROP NAMED COLLECTION query, Alter NAMED COLLECTION query, ALTER, DROP access entity query, GRANT or REVOKE query, REVOKE, GRANT, EXTERNAL DDL query, EXTERNAL DDL FROM, TCL query, BEGIN TRANSACTION, COMMIT, ROLLBACK, SET TRANSACTION SNAPSHOT, Delete query, DELETE, BACKUP or RESTORE query, BACKUP, RESTORE",
	],
	[
		"system foo",
		"SYNTAX_ERROR",
		"Syntax error: failed at position 8 ('foo'): foo. Expected one of: UNKNOWN, SHUTDOWN, KILL, SUSPEND, DROP DNS CACHE, DROP CONNECTIONS CACHE, DROP MARK CACHE, DROP UNCOMPRESSED CACHE, DROP INDEX MARK CACHE, DROP INDEX UNCOMPRESSED CACHE, DROP MMAP CACHE, DROP COMPILED EXPRESSION CACHE, DROP FILESYSTEM CACHE, DROP SCHEMA CACHE, DROP FORMAT SCHEMA CACHE, DROP S3 CLIENT CACHE, STOP LISTEN QUERIES, START LISTEN QUERIES, RESTART REPLICAS, RESTART REPLICA, RESTORE REPLICA, WAIT LOADING PARTS, DROP REPLICA, JEMALLOC PURGE, JEMALLOC ENABLE PROFILE, JEMALLOC DISABLE PROFILE, JEMALLOC FLUSH PROFILE, SYNC REPLICA, RELOAD DICTIONARY, RELOAD DICTIONARIES, RELOAD MODEL, RELOAD MODELS, RELOAD FUNCTION, RELOAD FUNCTIONS, RELOAD EMBEDDED DICTIONARIES, RELOAD CONFIG, RESTART DISK, STOP MERGES, START MERGES, STOP TTL MERGES, START TTL MERGES, STOP FETCHES, START FETCHES, STOP MOVES, START MOVES, STOP REPLICATED SENDS, START REPLICATED SENDS, STOP REPLICATION QUEUES, START REPLICATION QUEUES, FLUSH LOGS, FLUSH DISTRIBUTED, STOP DISTRIBUTED SENDS, START DISTRIBUTED SENDS, START THREAD FUZZER, STOP THREAD FUZZER, PAUSE STREAM, RECOVER STREAM, RESUME STREAM, PAUSE MATERIALIZED VIEW, RESUME MATERIALIZED VIEW, ABORT MATERIALIZED VIEW, RECOVER MATERIALIZED VIEW, SET LOG LEVEL, SHOW LOGGERS, PAUSE TASK, RESUME TASK, EXECUTE TASK, INSTALL PYTHON PACKAGE, UNINSTALL PYTHON PACKAGE, LIST PYTHON PACKAGES, END, UNPAUSE STREAM, UNPAUSE MATERIALIZED VIEW, UNPAUSE TASK",
	],
];

test("messages for wrong queries", () => {
	for (const [query, codeName, message] of wrong) {
		assert.throws(
			() => parseStatement(query, { clickhouseCompatible: true }),
			(error: DbError) => {
				assert.equal(error.message, message, query);
				assert.equal(error.codeName, codeName, query);
				return error instanceof DbError;
			},
		);
	}
});

test("what is nested too deeply is refused", () => {
	const deep = { codeName: "TOO_DEEP_RECURSION", message: /^Maximum parse depth \(1000\) exceeded/ };
	for (const [open, close] of ["()", "[]"]) {
		assert.throws(() => parseStatement(`SELECT ${open!.repeat(100_000)}1${close!.repeat(100_000)}`, { maxSize: 0 }), deep);
	}
	assert.throws(() => parseStatement("SELECT ((((1))))", { maxDepth: 10 }), { codeName: "TOO_DEEP_RECURSION" });
	assert.throws(() => parseStatement("SELECT 1, 2, 3", { maxSize: 10 }), /Max query size exceeded/);
});
