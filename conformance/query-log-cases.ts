/** Statements for `query-log.ts`: `settings | statement`, the settings as in the address of a request. */

/** What the statements use. */
export const setup: readonly string[] = [
	"drop view if exists log_qv",
	"drop stream if exists log_q",
	"drop stream if exists log_q2",
	"create stream log_q (a int32, `b c` string, d date) engine=MergeTree order by a",
	"insert into log_q values (1,'x','2020-01-01'),(2,'y','2020-01-02')",
	"create view log_qv as select a from log_q",
];

export const cleanup: readonly string[] = ["drop view if exists log_qv", "drop stream if exists log_q", "drop stream if exists log_q2"];

export const cases = `
| select 1
| select /* c */ 1 ;
| select a, \`b c\` from log_q where d > '2020-01-01' order by a
| select sum(a), count_if(a > 1), to_string(a) from log_q group by a
| select a from log_qv
| select x.a, y.d from log_q as x join log_q as y on x.a = y.a
| select * from numbers(3)
| select number from system.numbers limit 1
| select (select max(a) from log_q), a in (select a from log_q) from log_q
| with t as (select a from log_q) select * from t union all select 5
| insert into log_q (a) select 7
| insert into log_q (a) values (8), (9)
log_insert_query=0 | insert into log_q (a) values (8)
log_insert_query=1 | insert into log_q (a) values (8), (9)
log_insert_query=1 | insert into log_q (a) select number from numbers(3)
| create stream log_q2 (a int, b nullable(string), c low_cardinality(string)) engine=MergeTree order by a
| alter stream log_q2 add column z int
| alter stream log_q2 delete where a = 1
| rename stream log_q2 to log_q3
| drop stream log_q3
| create database log_db
| drop database log_db
| show streams
| show create log_q
| describe log_q
| describe table(numbers(1))
| exists log_q
| use default
| set max_threads=1
| explain select a from log_q
| system flush logs
| kill query where query_id='nix' sync
| optimize stream log_q final
| truncate stream log_q2
| select nix
| select nix from log_q
| selec 1
| select throw_if(number = 2) from numbers(5)
| select * from nix
| drop stream nix
log_queries=0 | select 2
log_comment=hello | select 2
log_comment=0123456789012345678901234567890123456789&max_query_size=30 | select 2
log_formatted_queries=1 | select   a+1 as   b from log_q
log_query_settings=0 | select 2
log_profile_events=0 | select 2
log_queries_cut_to_length=10 | select 1234567890
log_queries_min_type=QUERY_FINISH | select 2
log_queries_min_type=EXCEPTION_BEFORE_START | select nix
log_queries_min_type=EXCEPTION_WHILE_PROCESSING | select nix
log_queries_min_type=EXCEPTION_WHILE_PROCESSING | select throw_if(1)
log_queries_min_query_duration_ms=100 | select 3
log_queries_min_query_duration_ms=100 | select sleep(0.2)
log_queries_min_query_duration_ms=100 | select nix
log_queries_probability=0 | select 2
log_queries_probability=0.999999999 | select 2
| select 2 settings log_comment='in query', max_threads=2, log_queries_min_type='QUERY_FINISH'
| select 2 settings log_queries=0
| select encrypt('aes-128-ecb', 'text', '1234567890123456')
param_x=5 | select {x:int}
| grant select on *.* to nobody
| create user log_user identified by 'secret'
| drop user log_user
| check stream log_q
| select 1 format JSON
| select a from log_q format CSV
| show processlist
| show grants
| select array_sum(x -> x + 1, [1, 2]), quantile(0.5)(number), sum_map([1], [2]) from numbers(2)
| select cast(1 as decimal(10, 2)), CAST('2020-01-01' as datetime64(3)), [1]::array(string)
| select A, UPPER(\`b c\`), SUM(a) over () from (select a as A, * from log_q)
| select dict_get('nix', 'a', 1)
database=system | select name from settings limit 1
| insert into function file('log_ql.csv', 'CSV', 'a int') select 1
| select count() from log_q
| select count() from log_q where a > 0
| select a from (select a, d from log_q)
| select a from (select a, d from log_q where d > '2000-01-01') as x inner join (select a, \`b c\` from log_q) as y using a
| select a from log_q prewhere d > '2000-01-01'
| select a from log_q final
| select 1 where 0
| select * from (select 1 as x, 2 as y)
| explain pipeline select a from log_q
| explain syntax select a from log_q
| explain ast select a from log_q
| create stream log_s (x int32)
| create materialized view log_qmv as select x + 1 as y from log_s
| create view log_v2 as select a from log_q
| drop view log_v2
| drop view log_qmv
max_execution_time=2 | select x from log_s
max_execution_time=2 | select x from log_s emit version
| select x from table(log_s)
| select count() from table(log_s)
| select x + 1 as y, count() from table(log_s) group by y order by y limit 3
| select name from system.tables where database = 'nix'
| insert into log_s (x) values (1)
log_insert_query=1 | insert into log_s (x) values (1)
log_insert_query=1 | insert into log_q (a) select x from table(log_s)
log_insert_query=1 | insert into log_q (a) values ('x')
log_insert_query=1 | insert into nix (a) values (1)
| insert into log_q (a) settings log_insert_query=1 values (5)
| drop stream log_s
| set max_threads = 2
calculate_text_stack_trace=0 | select throw_if(1)
calculate_text_stack_trace=1 | select throw_if(1)
calculate_text_stack_trace=0 | select nix
calculate_text_stack_trace=1 | select nix
| select 'secret12 and secret3', 1
log_formatted_queries=1 | select 'secret12', a from log_q where a = 1 order by a
log_queries_cut_to_length=20 | select 'secret12 and much more behind it'
| select throw_if(1, 'secret77')
log_queries_min_query_duration_ms=1000 | select sleep(1.2)
log_queries_min_query_duration_ms=1000 | select throw_if(sleep(1.2) = 0)
log_queries_min_query_duration_ms=1000 | select 3
| select a, (select max(number) from numbers(3)) from log_q order by a limit 1
| with 5 as x select x, now() > '2000-01-01'
| select dictionary('nix')
| select decrypt('aes-128-ecb', 'x', '1234567890123456')
| create dictionary log_di (id uint64, v string) primary key id source(clickhouse(host 'h' user 'u' password 'pw' db 'd' table 't')) layout(flat()) lifetime(0)
| drop dictionary if exists log_di
| create user log_us identified with plaintext_password by 'pw'
| alter user log_us identified by 'pw2'
| drop user log_us
| create named collection log_nc as password = 'pw', b = 1
| drop named collection log_nc
| create function log_f as (x) -> x + 1
| select log_f(a) from log_q
| drop function log_f
| truncate stream log_q
| show functions
| show databases
| describe (select 1)
`;
