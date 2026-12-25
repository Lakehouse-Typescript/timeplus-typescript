import type { RawRequest } from "./http-cases.ts";

/**
 * Requests of the REST interface for `http-requests.ts`: the method and the path, headers in brackets, and the body. They are sent in this
 * order, since some use what others have made.
 */
const lines = String.raw`
GET /proton/ping
GET /timeplusd/info
GET /proton/info
GET /proton/nothing
GET /timeplusd/v1/nothing
GET /proton/v1/ddl/streams [x-timeplus-user: nobody]
POST /proton/v1/ddl/streams {"name": "srv_r1", "columns": [{"name": "a", "type": "int32"}, {"name": "b", "type": "string", "default": "x y", "comment": "about b"}, {"name": "c", "type": "float64", "nullable": true, "compression_codec": "ZSTD(3)"}, {"name": "d", "type": "int32", "alias": "a + 1"}], "ttl_expression": "to_datetime(_tp_time) + INTERVAL 7 DAY"}
POST /proton/v1/ddl/streams {"name": "srv_r1", "columns": [{"name": "a", "type": "int32"}]}
GET /proton/v1/ddl/streams/default/srv_r1
GET /proton/v2/ddl/default/streams/srv_r1
POST /proton/v1/ingest/streams/srv_r1 {"columns":["a","b","c"],"data":[[1,"one",1.5],["2","two",null]]}
POST /proton/v1/ingest/streams/srv_r1?mode=sync {"columns":["a","b"],"data":[[3,"three"]]}
POST /proton/v2/ingest/default/streams/srv_r1 {"columns":["a","b"],"data":[[4,"four"]]}
POST /proton/v1/ingest/streams/srv_r1 {"data":[[3,"three"]]}
POST /proton/v1/ingest/streams/srv_r1 {"columns":["a","b"]}
POST /proton/v1/ingest/streams/srv_r1 {"columns":"a","data":[[1]]}
POST /proton/v1/ingest/streams/srv_r1 {"columns":["a","nope"],"data":[[1,2]]}
POST /proton/v1/ingest/streams/srv_r1 {"columns":["a"],"data":[["x"]]}
POST /proton/v1/ingest/streams/srv_none {"columns":["a"],"data":[[1]]}
POST /proton/v1/ingest/streams/srv_r1 hello
POST /proton/v1/ingest/streams/srv_r1
POST /proton/v1/search {"query": "select a, b, c from table(srv_r1) order by a"}
POST /proton/v1/search?default_format=JSONEachRow {"query": "select a, b from table(srv_r1) order by a"}
POST /proton/v1/search?default_format=TSV {"query": "select a, b from table(srv_r1) order by a", "offset": 1, "page_size": 2}
POST /proton/v1/search {"query": "select a, b from table(srv_r1) order by a", "offset": 1}
POST /proton/v1/search {"query": "select a, b from table(srv_r1) order by a", "offset": -1, "page_size": 2}
POST /proton/v1/search {"query": "select a, b from srv_none"}
POST /proton/v1/search {"query": "select 1", "mode": "nothing"}
POST /proton/v1/search {"query": "select a from srv_r1 order by a", "mode": "table"}
POST /proton/v1/search?max_block_size=x {"query": "select 1"}
POST /proton/v1/search {}
POST /proton/v1/search {"query":1}
POST /proton/v1/search nonsense
POST /proton/v1/search
POST /proton/v1/sqlanalyzer {"query": "select a, count() from srv_r1 group by a"}
POST /proton/v1/sqlanalyzer {"query": "select a, sum(c) as s from table(srv_r1) group by a, b order by a limit 3"}
POST /proton/v1/sqlanalyzer {"query": "select * from (select a as x from srv_r1) as t inner join table(srv_r1) as u on t.x = u.a union all select 1"}
POST /proton/v1/sqlanalyzer {"query": "select 1"}
POST /proton/v1/sqlanalyzer {"query": "insert into srv_r1 (a) values (1)"}
POST /proton/v1/sqlanalyzer {"query": "create stream x (a int32)"}
POST /proton/v1/sqlanalyzer {"query": "show streams"}
POST /proton/v1/sqlanalyzer {"query": "selec 1"}
POST /proton/v1/sqlanalyzer {"query": ""}
POST /proton/v1/sqlanalyzer {"query": "select a from srv_none"}
POST /proton/v1/sqlformat {"query": "select a,b from x where c=1"}
POST /proton/v1/sqlformat {"query": "select from from"}
GET /proton/v1/dependencies
GET /proton/v1/dependencies/default
GET /proton/v1/dependencies/default/srv_r1
GET /proton/v1/dependencies/srv_nodb
GET /proton/v1/storageinfo/default/srv_r1
GET /proton/v1/storageinfo/default?simple=1
GET /proton/v1/storageinfo/default/srv_none
GET /proton/v1/storageinfo/srv_nodb
GET /proton/v1/python_status
GET /proton/v1/python_packages
GET /proton/v1/clusterinfo
GET /proton/apis
POST /proton/v1/pipeline_metrics {"query_id": "x"}
POST /proton/v1/pipeline_metrics {}
GET /proton/v1/ddl/inputs
GET /proton/v1/ddl/inputs/default/x
GET /proton/v1/ddl/inputs/srv_nodb
PATCH /proton/v1/ddl/streams/srv_r1 {"ttl_expression": ""}
PATCH /proton/v1/ddl/streams/srv_r1 {"logstore_retention_ms": 86400000, "logstore_retention_bytes": 1000000}
PATCH /proton/v1/ddl/streams/srv_r1 {"logstore_retention_ms": "x"}
PATCH /proton/v1/ddl/streams/srv_r1 {}
PATCH /proton/v1/ddl/streams/srv_none {"ttl_expression": ""}
GET /proton/v1/ddl/streams/default/srv_r1
GET /proton/v1/ddl/streams/default/srv_none
GET /proton/v1/ddl/streams/srv_nodb
GET /proton/v2/ddl/srv_nodb/streams
DELETE /proton/v1/ddl/streams/srv_r1?mode=bad
DELETE /proton/v1/ddl/streams/srv_r1?mode=truncate
DELETE /proton/v1/ddl/streams/srv_r1
DELETE /proton/v1/ddl/streams/srv_r1
POST /proton/v1/ddl/streams {"columns": []}
POST /proton/v1/ddl/streams {"name": "srv_r2", "columns": [{"name": "a"}]}
POST /proton/v1/ddl/streams {"name": "srv_r2", "columns": [{"name": "_tp_time", "type": "int8"}]}
POST /proton/v1/ddl/streams {"name": "srv_r2", "columns": [{"name": "a", "type": "int8"}], "mode": "odd"}
POST /proton/v1/ddl/streams {"name": "srv_r2", "columns": [{"name": "a", "type": "int8"}], "mode": "versioned_kv"}
POST /proton/v1/ddl/streams {"name": "srv_r2", "columns": [{"name": "a", "type": "nothing_such"}]}
POST /proton/v1/ddl/streams {"name": "srv_r2", "columns": [{"name": "a", "type": "int8"}], "shards": 0}
POST /proton/v1/ddl/streams {"name": "srv_r2", "columns": [{"name": "a", "type": "int8"}], "partition_by_granularity": "Y"}
POST /proton/v1/ddl/streams {"name": "srv_r2", "columns": [{"name": "k", "type": "int32"}, {"name": "v", "type": "string"}], "mode": "versioned_kv", "primary_key": "k"}
GET /proton/v1/ddl/streams/default/srv_r2
DELETE /proton/v2/ddl/default/streams/srv_r2
POST /proton/v1/ddl/streams?logstore_retention_ms=1000 {"name": "srv_r3", "columns": [{"name": "k", "type": "int32"}], "shards": 2, "event_time_column": "now64(3)", "order_by_granularity": "H", "partition_by_granularity": "D"}
GET /proton/v1/ddl/streams/default/srv_r3
DELETE /proton/v1/ddl/streams/srv_r3
POST /proton/v1/ddl/databases {"name": "srv_db"}
GET /proton/v1/ddl/databases
POST /proton/v1/ddl/databases {"name": "srv_db"}
DELETE /proton/v1/ddl/databases/srv_db
DELETE /proton/v1/ddl/databases/srv_db
POST /proton/v1/ddl/databases {}
POST /proton/v1/ddl/rawstores {"name": "srv_raw"}
GET /proton/v1/ddl/rawstores
POST /proton/v1/ingest/rawstores/srv_raw {"data":[{"_raw":"x"}]}
DELETE /proton/v1/ddl/rawstores/srv_raw
POST /proton/v1/ddl/externalstreams {"name": "srv_ext", "columns": [{"name": "raw", "type": "string"}], "settings": [{"key": "type", "value": "nothing"}]}
POST /proton/v1/ddl/externalstreams {"name": "srv_ext", "columns": [{"name": "raw", "type": "string"}]}
GET /proton/v1/udfs
GET /proton/v1/udfs/srv_f
POST /proton/v1/udfs {"name": "srv_f", "type": "javascript", "arguments": [{"name": "x", "type": "float32"}], "return_type": "float32", "source": "function srv_f(v) { return v.map(x => x + 1); }"}
GET /proton/v1/udfs/srv_f
POST /proton/v1/udfs {"name": "srv_f", "type": "javascript", "arguments": [], "return_type": "float32", "source": "x"}
POST /proton/v1/udfs {"name": "srv_f"}
DELETE /proton/v1/udfs/srv_f
DELETE /proton/v1/udfs/srv_f
DELETE /proton/v1/udfs
GET /proton/v1/log_level
POST /proton/v1/log_level {"level": "nothing"}
POST /proton/v1/log_level {}
POST /proton/v1/log_level {"level": "information", "logger_name": "srv_no_logger"}
POST /proton/v1/log_level {"level": "information", "logger_name": "a'b"}
PUT /proton/v1/ddl/streams {}
POST /proton/ping
GET /proton/v1/search
GET /proton/v1/udfs [x-timeplus-query-id: my-id]
GET /proton/v1/udfs?session_id=s1&session_timeout=x

POST / drop view if exists srv_v
POST / drop view if exists srv_mv
POST / drop stream if exists srv_s1
POST / drop stream if exists srv_t1
POST / create stream srv_s1 (id int32, name string, v float64) comment 'c'
POST / create stream srv_t1 (n string, s float64)
POST / create view srv_v as select id, name from srv_s1
POST / create materialized view srv_mv into srv_t1 as select name as n, sum(v) as s from srv_s1 group by n
POST /proton/v1/sqlanalyzer {"query": "select * from srv_v"}
POST /proton/v1/sqlanalyzer {"query": "select id, count() from srv_v group by id"}
POST /proton/v1/sqlanalyzer {"query": "select n, s from srv_mv"}
POST /proton/v1/sqlanalyzer {"query": "select n from table(srv_mv)"}
POST /proton/v1/sqlanalyzer {"query": "select window_start, name, sum(v) from tumble(srv_s1, 5s) group by window_start, name"}
POST /proton/v1/sqlanalyzer {"query": "select t.id, u.n from srv_s1 as t inner join srv_t1 as u on t.name = u.n"}
POST /proton/v1/sqlanalyzer {"query": "select count() from srv_s1 where v > 1"}
POST /proton/v1/sqlanalyzer {"query": "with x as (select id from table(srv_s1)) select * from x"}
POST /proton/v1/sqlanalyzer {"query": "select id + 1 as k, max(v) from table(srv_s1) group by k"}
POST /proton/v1/sqlanalyzer {"query": "select id, name from table(srv_s1) where id in (select 1)"}
POST /proton/v1/sqlanalyzer {"query": "select id from table(srv_s1) union all select 2"}
POST /proton/v1/sqlanalyzer {"query": "select length(name) from table(srv_s1) order by v"}
POST /proton/v1/sqlanalyzer {"query": "select * from table(srv_s1)"}
POST /proton/v1/sqlanalyzer {"query": "select id as a, id as b from table(srv_s1)"}
POST /proton/v1/sqlanalyzer {"query": "select _tp_time, count() from table(srv_s1) group by _tp_time"}
POST /proton/v1/sqlanalyzer {"query": "select 1 + 1 as x, 'a'"}
POST /proton/v1/sqlanalyzer {"query": "select number from numbers(3)"}
POST /proton/v1/sqlanalyzer {"query": "select name, row_number() over (partition by name) from table(srv_s1)"}
POST /proton/v1/sqlanalyzer {"query": "select max(id) from table(srv_s1) having max(id) > 1"}
POST /proton/v1/sqlanalyzer {"query": "select id from srv_s1 limit 3 settings max_threads=1"}
POST /proton/v1/sqlanalyzer {"query": "explain select 1"}
POST /proton/v1/sqlanalyzer {"query": "describe srv_s1"}
POST /proton/v1/sqlanalyzer {"query": "drop stream srv_nope"}
POST /proton/v1/sqlanalyzer {"query": "alter stream srv_s1 add column x int32"}
POST /proton/v1/sqlanalyzer {"query": "insert into srv_s1(id) values (1)"}
POST /proton/v1/sqlanalyzer {"query": "kill query where 1"}
POST /proton/v1/sqlanalyzer {"query": "system flush logs"}
POST /proton/v1/sqlanalyzer {"query": "optimize table srv_s1"}
POST /proton/v1/sqlanalyzer {"query": "use default"}
POST /proton/v1/sqlanalyzer {"query": "set max_threads=1"}
POST /proton/v1/sqlanalyzer {"query": "exists stream srv_s1"}
POST /proton/v1/sqlanalyzer {"query": "show create srv_s1"}
POST /proton/v1/sqlanalyzer {"query": "show databases"}
POST /proton/v1/sqlanalyzer {"query": "show processlist"}
POST /proton/v1/sqlanalyzer {"query": "grant select on *.* to x"}
POST /proton/v1/sqlanalyzer {"query": "create user u"}
POST /proton/v1/sqlanalyzer {"query": "rename stream a to b"}
POST /proton/v1/sqlanalyzer {"query": "show functions"}
POST /proton/v1/sqlanalyzer {"query": "select 1; select 2"}
POST /proton/v1/sqlanalyzer {"query": "select 1 format JSON"}
POST /proton/v1/sqlanalyzer {"query": " "}
POST /proton/v1/sqlformat {"query": "select a, b from (select 1 as a, 2 as b) where a in (1,2,3) group by a, b having count() > 1 order by a limit 3"}
POST /proton/v1/sqlformat {"query": "create stream x (a int32, b string default 'x') partition by a order by b ttl _tp_time + interval 1 day settings mode='changelog'"}
POST /proton/v1/sqlformat {"query": "select '\u00fc'"}
POST /proton/v1/sqlformat {"query": "insert into x values (1)"}
GET /proton/v1/ddl/streams/default/srv_v
GET /proton/v1/ddl/streams/default/srv_mv
GET /proton/v1/ddl/streams/default/srv_t1
GET /proton/v1/ddl/streams/default?include_internal_streams=1
GET /proton/v1/dependencies/default
GET /proton/v1/dependencies/default/srv_mv
GET /proton/v1/dependencies/default/srv_s1
GET /proton/v1/dependencies/nope
GET /proton/v1/storageinfo/default/srv_mv
GET /proton/v1/storageinfo/default/srv_v
GET /proton/v1/storageinfo/nope
GET /proton/v1/storageinfo/default?simple=1&sort=0
GET /proton/v1/ddl/inputs
GET /proton/v1/ddl/inputs/default/none
GET /proton/v1/udfs
GET /proton/v1/udfs/none
GET /proton/v1/ddl/rawstores
POST /proton/v1/udfs {"name": "srv_twice", "type": "javascript", "arguments": [{"name": "x", "type": "int32"}], "return_type": "int32", "source": "function srv_twice(x) { return x.map(a => a * 2) }"}
GET /proton/v1/udfs/srv_twice
POST /proton/v1/search?default_format=TSV {"query": "select srv_twice(to_int32(4))"}
POST /proton/v1/udfs {"name": "srv_twice", "type": "javascript", "arguments": [{"name": "x", "type": "int32"}], "return_type": "int32", "source": "function srv_twice(x) { return x }"}
POST /proton/v1/udfs {"name": "srv bad", "type": "javascript", "arguments": [], "return_type": "int32", "source": ""}
POST /proton/v1/udfs {"name": "srv_bad", "type": "nothing", "arguments": [], "return_type": "int32"}
DELETE /proton/v1/udfs/srv_twice
DELETE /proton/v1/udfs/srv_twice
DELETE /proton/v1/udfs
POST /proton/v1/search?default_format=TSV {"query": "select throw_if(number = 3) from numbers(10)"}
POST /proton/v1/search?default_format=TSV {"query": "select 1 format JSON"}
POST /proton/v1/search?default_format=TSV [accept-encoding: gzip] {"query": "select * from numbers(3)", "mode": "standard"}
POST /proton/v1/search?default_format=Nothing {"query": "select 1"}
POST /proton/v1/search?default_format=CSV&param_x=3 {"query": "select {x:int32}"}
POST / drop view srv_v
POST / drop view srv_mv
POST / drop stream srv_s1
POST / drop stream srv_t1
`;

export const restRequests: readonly RawRequest[] = lines
	.split("\n")
	.filter((line) => line !== "")
	.map((line) => {
		const [, method, path, headers, body] = /^(\S+) (\S+)((?: \[[^\]]+\])*)(?: (.*))?$/.exec(line)!;
		const given = [...headers!.matchAll(/\[([^\]]+)\]/g)].map(([, header]) => `${header}\r\n`).join("");
		const user = given.includes("x-timeplus-user") ? "" : "x-timeplus-user: tester\r\n";
		const bytes = Buffer.from(body ?? "").toString("latin1");
		const length = body || method === "POST" ? `Content-Length: ${bytes.length}\r\n` : "";
		const head = `${method} ${path} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n${user}${given}${length}\r\n`;
		return { name: line.slice(0, 200), text: head + bytes, quiet: 3000 };
	});
