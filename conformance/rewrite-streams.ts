import { DbError } from "../src/common/errors.ts";
import { Settings } from "../src/common/settings.ts";
import { formatNode, parseStatement, type SelectUnion } from "../src/parser/index.ts";
import { applySettings, QueryRewriter } from "./rewrite-driver.ts";
import { numberSubqueries, rows, ServerContext, ServerError, ServerFunctions, SyncServer } from "./rewrite-server.ts";

/**
 * Compares rewritten streaming queries with `EXPLAIN SYNTAX` of a real Proton.
 * `PROTON_URL` is its HTTP port for tables, `PROTON_STREAM_URL` the one for streams.
 */

const database = `rewrite_streams_${process.pid}`;

const definitions = [
	"CREATE STREAM st (i int, k string, v float64, raw string)",
	"CREATE STREAM s2 (i int, k string, w float64)",
	"CREATE STREAM vkv (k string, v int) PRIMARY KEY k SETTINGS mode = 'versioned_kv'",
	"CREATE STREAM vk2 (k string, w int) PRIMARY KEY k SETTINGS mode = 'versioned_kv'",
	"CREATE STREAM vk3 (k string, z int) PRIMARY KEY k SETTINGS mode = 'versioned_kv'",
	"CREATE STREAM ckv (k string, v int) PRIMARY KEY k SETTINGS mode = 'changelog_kv'",
	"CREATE STREAM cl (k string, v int) SETTINGS mode = 'changelog'",
	"CREATE VIEW flat AS SELECT i, k FROM st WHERE i > 1",
	"CREATE VIEW totals AS SELECT k, count() AS c FROM st GROUP BY k",
];

const queries = `
SELECT * FROM st
SELECT * FROM vkv
SELECT * FROM ckv
SELECT * FROM cl
SELECT * FROM table(st)
SELECT * FROM flat
SELECT * FROM totals
SELECT i + 1 AS a, a * 2 FROM st WHERE a > 3
SELECT now(), now64(), today(), v FROM st
SELECT now(), now64() FROM table(st)
SELECT lag(v), neighbor(v, 1), row_number() FROM st
SELECT __streaming_now(), v FROM table(st)
SELECT count(), sum(v), avg(v), min(v), max(v) FROM st
SELECT count(), sum(v), avg(v), min(v), max(v) FROM vkv
SELECT count(v), count(*), count(1), count_if(v > 1), sum_if(v, v > 1), count_distinct(v) FROM vkv
SELECT unique(v), unique_exact(v), count(DISTINCT v), sum(DISTINCT v) FROM st
SELECT unique(v), unique_exact(v) FROM ckv
SELECT count(DISTINCT v) FROM ckv
SELECT sum(DISTINCT v) FROM ckv
SELECT min_k(v, 3), max_k(v, 3), arg_min(v, k), arg_max(v, k) FROM cl
SELECT top_k(v, 3) FROM cl
SELECT group_array(v) FROM cl
SELECT latest(v) FROM vkv
SELECT earliest(v) FROM vkv
SELECT any(v) FROM ckv
SELECT quantile(0.5)(v), median(v), p90(v) FROM vkv
SELECT stddev_pop(v) FROM vkv
SELECT count() AS c, k FROM vkv GROUP BY k HAVING c > 1
SELECT k, count() FROM st GROUP BY k EMIT CHANGELOG
SELECT k, count(), _tp_delta FROM st GROUP BY k EMIT CHANGELOG
SELECT * FROM st EMIT CHANGELOG
SELECT * FROM vkv EMIT CHANGELOG
SELECT *, _tp_delta FROM vkv EMIT CHANGELOG
SELECT k, v, _tp_delta FROM vkv EMIT CHANGELOG
SELECT k, v, _tp_delta AS d FROM vkv EMIT CHANGELOG
SELECT * FROM ckv EMIT CHANGELOG
SELECT k, v FROM ckv EMIT CHANGELOG
SELECT count() FROM (SELECT * FROM vkv)
SELECT count() FROM (SELECT * FROM ckv)
SELECT count() FROM (SELECT k FROM vkv WHERE v > 2)
SELECT count() FROM (SELECT k FROM vkv WHERE v > 2) WHERE k = 'a'
SELECT count() FROM (SELECT * FROM st EMIT CHANGELOG)
SELECT count() FROM (SELECT * FROM (SELECT k FROM vkv))
SELECT sum(c) FROM (SELECT k, count() AS c FROM st GROUP BY k)
SELECT sum(c), max(c) FROM (SELECT k, count() AS c FROM vkv GROUP BY k) WHERE c > 1
SELECT max(s) FROM (SELECT sum(c) AS s FROM (SELECT k, count() AS c FROM st GROUP BY k))
SELECT k, c FROM (SELECT k, count() AS c FROM st GROUP BY k) WHERE c > 1
SELECT sum(c) FROM totals
SELECT count() FROM flat
SELECT * FROM (SELECT k, count() AS c FROM st GROUP BY k) AS x JOIN vkv ON x.k = vkv.k
SELECT * FROM st JOIN vkv ON st.k = vkv.k
SELECT st.k, vkv.v FROM st INNER JOIN vkv ON st.k = vkv.k
SELECT st.k, vkv.v FROM st LEFT JOIN vkv ON st.k = vkv.k
SELECT st.k, vkv.v FROM st LEFT ANY JOIN vkv ON st.k = vkv.k
SELECT st.k, vkv.v FROM st ASOF JOIN vkv ON st.k = vkv.k AND st._tp_time >= vkv._tp_time
SELECT st.k, s2.w FROM st JOIN s2 ON st.k = s2.k AND date_diff_within(10s)
SELECT vkv.k, vk2.w FROM vkv JOIN vk2 ON vkv.k = vk2.k
SELECT * FROM vkv JOIN vk2 ON vkv.k = vk2.k
SELECT vkv.k, vk2.w, _tp_delta FROM vkv JOIN vk2 ON vkv.k = vk2.k EMIT CHANGELOG
SELECT vkv.k, vk2.w FROM vkv JOIN vk2 ON vkv.k = vk2.k EMIT CHANGELOG
SELECT count(), sum(v) FROM vkv JOIN vk2 ON vkv.k = vk2.k
SELECT count() FROM (SELECT vkv.k FROM vkv JOIN vk2 ON vkv.k = vk2.k)
SELECT count() FROM (SELECT * FROM vkv JOIN vk2 ON vkv.k = vk2.k)
SELECT vkv.v, vk2.w, vk3.z FROM vkv JOIN vk2 ON vkv.k = vk2.k JOIN vk3 ON vkv.k = vk3.k
SELECT count() FROM vkv JOIN vk2 ON vkv.k = vk2.k JOIN vk3 ON vkv.k = vk3.k
SELECT ckv.k, cl.v FROM ckv JOIN cl ON ckv.k = cl.k
SELECT ckv.k, vk2.w FROM ckv JOIN vk2 USING (k)
SELECT vkv.k FROM vkv ANY JOIN cl ON vkv.k = cl.k
SELECT cl.k FROM cl ANY JOIN vkv ON vkv.k = cl.k
SELECT cl.k FROM cl CROSS JOIN vkv
SELECT cl.k FROM cl JOIN table(vkv) AS t ON cl.k = t.k
SELECT st.k FROM st JOIN table(ckv) AS t ON st.k = t.k
SELECT st.k FROM st JOIN table(cl) AS t ON st.k = t.k
SELECT st.k, _tp_delta FROM st JOIN table(vkv) AS t ON st.k = t.k EMIT CHANGELOG
SELECT count() FROM vkv JOIN table(vk2) AS t ON vkv.k = t.k
SELECT x.k FROM vkv AS x JOIN vk2 AS y ON x.k = y.k WHERE x.v > 1 AND y.w < 3
SELECT * FROM (SELECT * FROM vkv) AS x JOIN (SELECT k, w FROM vk2) AS y ON x.k = y.k
WITH x AS (SELECT k, v FROM vkv) SELECT count() FROM x
WITH x AS (SELECT k, count() AS c FROM st GROUP BY k) SELECT sum(c) FROM x
SELECT window_start, count() FROM tumble(st, 5s) GROUP BY window_start
SELECT window_start, window_end, k, count() FROM hop(st, 1s, 5s) GROUP BY window_start, window_end, k
SELECT window_start, count() FROM session(st, 5s) PARTITION BY k GROUP BY window_start
SELECT max(c) FROM (SELECT window_start, count() AS c FROM tumble(st, 5s) GROUP BY window_start)
SELECT window_start, count() FROM tumble(vkv, 5s) GROUP BY window_start
SELECT window_start, count() FROM tumble(ckv, 5s) GROUP BY window_start
SELECT count() FROM changelog(st, k)
SELECT * FROM changelog(st, k)
SELECT count() FROM changelog(vkv)
SELECT lag(v) OVER (PARTITION BY k) FROM st
SELECT k, lag(v) OVER (PARTITION BY k), lags(v, 1, 3) OVER (PARTITION BY k) FROM st
SELECT lag(v) OVER (PARTITION BY k ORDER BY v) FROM st
SELECT lag(v) OVER (PARTITION BY k), lag(v) FROM st
SELECT k, sum(v) FROM st PARTITION BY k
SELECT k, sum(v) FROM st PARTITION BY k GROUP BY i
SELECT sum(v) OVER (PARTITION BY k) FROM st
SELECT count() FROM st EMIT LAST 5m
SELECT * FROM st EMIT LAST 5m
SELECT window_start, count() FROM tumble(st, 5s) GROUP BY window_start EMIT LAST 1h ON PROCTIME
SELECT count() FROM st EMIT PERIODIC 5s
SELECT k, count() FROM st GROUP BY k EMIT ON UPDATE
SELECT window_start, count() FROM tumble(st, 5s) GROUP BY window_start EMIT AFTER WINDOW CLOSE WITH DELAY 2s
SELECT raw:a, raw:b FROM st
SELECT raw:a, raw:a FROM st
SELECT raw:a::int AS a, raw:b.c FROM st WHERE raw:a = '1'
SELECT raw:a, count() FROM st GROUP BY raw:a
SELECT emit_version(), count() FROM st
SELECT emit_version() FROM st
SELECT k FROM st WHERE _tp_time > earliest_timestamp()
SELECT k FROM st WHERE _tp_time > now() - 1h AND i > 3
SELECT k, v FROM vkv UNION ALL SELECT k, w FROM vk2
SELECT k, v FROM ckv UNION ALL SELECT k, w FROM vk2
SELECT count() FROM (SELECT k, v FROM vkv UNION ALL SELECT k, w FROM vk2)
SELECT count() FROM (SELECT k, v FROM st UNION ALL SELECT k, w FROM s2)
SELECT DISTINCT k FROM st
SELECT k, count() FROM st GROUP BY k ORDER BY k LIMIT 3
SELECT k, (SELECT max(v) FROM table(vkv)) FROM st
SELECT k FROM st WHERE k IN (SELECT k FROM table(vkv))
SELECT count() FROM vkv SETTINGS enforce_append_only = 1
SELECT count() FROM st SETTINGS query_mode = 'table'
SELECT count() FROM st SETTINGS seek_to = 'earliest'
SELECT count_retract(v) FROM st
SELECT sum_distinct_retract(v) FROM st
SELECT * EXCEPT v FROM vkv
SELECT count() FROM (SELECT * EXCEPT v FROM vkv)
SELECT count() FROM (SELECT vkv.* FROM vkv)
SELECT count() FROM (SELECT x.* FROM vkv AS x WHERE x.v > 1)
SELECT count() FROM (SELECT DISTINCT k FROM vkv)
SELECT count() FROM (SELECT k, _tp_delta FROM vkv)
SELECT count() FROM (SELECT k, _tp_delta AS d FROM vkv)
SELECT count() FROM (SELECT k, _tp_delta, _tp_delta FROM vkv)
SELECT count() FROM (SELECT * FROM ckv WHERE v > 2)
SELECT count() FROM (SELECT *, _tp_delta FROM ckv)
SELECT count() FROM (SELECT vkv._tp_delta FROM vkv)
SELECT k, count() FROM (SELECT k, count() AS c FROM vkv GROUP BY k) GROUP BY k
SELECT sum(c) FROM (SELECT k, count() AS c FROM st GROUP BY k) WHERE k = 'a'
SELECT sum(c) FROM (SELECT count() AS c FROM table(st))
SELECT sum(c) FROM (SELECT k, count() AS c FROM st GROUP BY k UNION ALL SELECT k, count() AS c FROM s2 GROUP BY k)
SELECT sum(c) FROM (SELECT window_start, k, count() AS c FROM tumble(st, 5s) GROUP BY window_start, k) GROUP BY k
SELECT x.k, x.c FROM totals AS x JOIN vkv ON x.k = vkv.k
SELECT count() FROM totals JOIN vkv ON totals.k = vkv.k
SELECT count() FROM flat JOIN vkv ON flat.k = vkv.k
SELECT x.k, y.c FROM vkv AS x JOIN (SELECT k, count() AS c FROM st GROUP BY k) AS y ON x.k = y.k
SELECT x.k, y.c FROM vkv AS x LEFT JOIN (SELECT k, count() AS c FROM vk2 GROUP BY k) AS y ON x.k = y.k WHERE y.c > 1
SELECT count() FROM vkv AS x JOIN (SELECT k, count() AS c FROM st GROUP BY k EMIT CHANGELOG) AS y ON x.k = y.k
SELECT * FROM vkv AS x JOIN vk2 AS y USING (k)
SELECT x.*, _tp_delta FROM vkv AS x JOIN vk2 AS y USING (k) EMIT CHANGELOG
SELECT *, _tp_delta FROM vkv AS x JOIN vk2 AS y USING (k) EMIT CHANGELOG
SELECT x.k, z.z FROM vkv AS x JOIN vk2 AS y ON x.k = y.k LEFT JOIN vk3 AS z ON y.k = z.k WHERE x.v > 1 AND z.z < 3
SELECT x.k, z.z, _tp_delta FROM vkv AS x JOIN vk2 AS y ON x.k = y.k LEFT JOIN vk3 AS z ON y.k = z.k EMIT CHANGELOG
SELECT * FROM vkv AS x JOIN vk2 AS y ON x.k = y.k JOIN vk3 AS z ON y.k = z.k
SELECT x.k, y.w, z.v FROM st AS x JOIN s2 AS y ON x.k = y.k AND date_diff_within(5s) JOIN vkv AS z ON y.k = z.k
SELECT x.k, y.w FROM st AS x LATEST JOIN s2 AS y ON x.k = y.k
SELECT x.k, y.w FROM vkv AS x LEFT LATEST JOIN vk2 AS y ON x.k = y.k
SELECT x.k, y.w FROM vkv AS x FULL JOIN vk2 AS y ON x.k = y.k
SELECT x.k, y.w FROM vkv AS x RIGHT JOIN vk2 AS y ON x.k = y.k
SELECT x.k FROM vkv AS x LEFT SEMI JOIN vk2 AS y ON x.k = y.k
SELECT count() FROM st, vkv WHERE st.k = vkv.k
SELECT x.k, y.v FROM table(st) AS x JOIN vkv AS y ON x.k = y.k
SELECT x.k, y.v FROM table(st) AS x JOIN table(vkv) AS y ON x.k = y.k
SELECT x.k, x._tp_time FROM st AS x JOIN s2 AS y ON x.k = y.k AND date_diff_within(5s) WHERE x._tp_time > earliest_timestamp() AND y._tp_time > earliest_timestamp()
SELECT k FROM st WHERE _tp_time > '2023-01-01' AND _tp_time < '2024-01-01'
SELECT k FROM st WHERE _tp_time > 'nonsense'
SELECT k FROM st WHERE _tp_time < earliest_timestamp()
SELECT k FROM st WHERE _tp_time > _tp_time
SELECT k FROM st WHERE _tp_sn >= 5
SELECT k FROM st WHERE _tp_sn >= -5
SELECT k FROM st WHERE _tp_time > i
SELECT k FROM st SETTINGS seek_to = '2023-01-01 00:00:00'
SELECT k FROM st WHERE i > 1 SETTINGS seek_to = '2023-01-01T00:00:00.5+08:00'
SELECT k FROM st SETTINGS seek_to = '1,2'
SELECT k FROM st SETTINGS seek_to = 'abc'
SELECT k FROM st SETTINGS seek_to = '5,2023-01-01'
SELECT count() FROM ckv WHERE _tp_time > earliest_timestamp()
SELECT group_uniq_array(v), group_array(v) FROM vkv
SELECT count(DISTINCT v, k) FROM vkv
SELECT sum(v + 1), sum_if(v + 1, k = 'a') AS s, s * 2 FROM vkv GROUP BY k HAVING s > 1
SELECT avg_if(v, v > 1), max_if(v, v > 1), arg_max_if(v, k, v > 1) FROM vkv
SELECT count_state(v) FROM vkv
SELECT unique_exact_if(k, v > 1) FROM vkv
SELECT __count_retract(v, _tp_delta) FROM vkv
SELECT count(v, _tp_delta) FROM ckv
SELECT first_value(v), last_value(v) FROM ckv
SELECT count() FROM changelog(st, k) WHERE v > 1
SELECT sum(v) FROM changelog(changelog(st, k), k)
SELECT k, lag(v) FROM st PARTITION BY k
SELECT k, row_number() OVER (PARTITION BY k) FROM st
SELECT k, lag(v) OVER w FROM st WINDOW w AS (PARTITION BY k)
SELECT k, lag(v) OVER (PARTITION BY k), lag(v) OVER (PARTITION BY i) FROM st
SELECT k, lag(v) OVER (PARTITION BY k), count() FROM st
SELECT count() FROM (SELECT lag(v) OVER (PARTITION BY k) FROM st)
SELECT raw:a.b AS x, raw:a.b AS y, raw:c FROM st
SELECT x.raw:a, x.raw:b FROM st AS x
SELECT array_join([raw:a, raw:b]) FROM st
SELECT count() FROM (SELECT raw:a AS a, raw:b AS b FROM st) WHERE a = '1'
SELECT count() FROM st GROUP BY k EMIT LAST 10s
SELECT count() FROM st EMIT LAST 1h SETTINGS keep_windows = 10
SELECT i, _tp_time FROM st WHERE i > 1 EMIT LAST 5m
SELECT window_start, count() FROM tumble(st, 5s) GROUP BY window_start EMIT LAST 1h
SELECT window_start, count() FROM hop(st, 1s, 5s) GROUP BY window_start EMIT LAST 1h
SELECT count() FROM st EMIT LAST 1h PERIODIC 1s
SELECT count() FROM st EMIT LAST 1h ON PROCTIME
SELECT * FROM table(st) EMIT LAST 5m
SELECT count() FROM table(vkv) EMIT CHANGELOG
SELECT k, max(v) FROM st GROUP BY k EMIT CHANGELOG PERIODIC 1s
SELECT k, max(v), _tp_delta FROM st GROUP BY k EMIT CHANGELOG PERIODIC 1s
SELECT emit_version(), count() FROM table(st)
SELECT k, count() FROM st GROUP BY k WITH TOTALS
SELECT k FROM st LIMIT 3
SELECT k FROM st ORDER BY k
SELECT v FROM (SELECT v FROM vkv ORDER BY v) ORDER BY v
SELECT to_start_of_minute(_tp_time) AS m, count() FROM vkv GROUP BY m
`
	.trim()
	.split("\n");

const server = new SyncServer();
const streams = new SyncServer(process.env.PROTON_STREAM_URL ?? "http://localhost:3218");
const functions = new ServerFunctions(server);
const base = { default_format: "TSVRaw", database };
const serverSettings = rows(server.run("SELECT name, value FROM system.settings WHERE changed FORMAT TSV")) as [string, string][];

const messageOf = (text: string): string => /DB::Exception: ([\s\S]*?)\.? \([A-Z_0-9]+\)/.exec(text)?.[1] ?? text;

function rewritten(sql: string): string {
	const settings = new Settings([...serverSettings, ["query_mode", "streaming"]]);
	try {
		const query = parseStatement(sql) as SelectUnion;
		for (const select of query.queries) if (select.kind === "select") applySettings(settings, select.settings ?? []);
		new QueryRewriter(new ServerContext(streams, functions, settings, base), database, new Map(), true).explain({ query });
		return numberSubqueries(formatNode(query, { multiline: true }));
	} catch (error) {
		if (error instanceof DbError) return `${error.code}. ${error.message.replace(/\.$/, "")}`;
		if (error instanceof ServerError) return `${error.answer.code}. ${messageOf(error.answer.text)}`;
		throw error;
	}
}

let same = 0;
rows(server.run(`CREATE DATABASE ${database}`));
try {
	for (const definition of definitions) rows(streams.run(definition, base));
	for (const sql of queries) {
		const { code, text } = streams.run(`EXPLAIN SYNTAX ${sql}`, base);
		const theirs = code ? `${code}. ${messageOf(text)}` : numberSubqueries(text.replace(/\n$/, ""));
		const ours = rewritten(sql);
		if (ours === theirs) same++;
		else console.log(`${sql}\n--- here\n${ours}\n--- there\n${theirs}\n`);
	}
} finally {
	server.run(`DROP DATABASE ${database} CASCADE`);
	await Promise.all([server.close(), streams.close()]);
}
console.log(`${same} of ${queries.length} are the same`);
