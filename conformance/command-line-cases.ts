/** Command lines for `command-lines.ts`, in the language of Bash. What `client`, `proton` and `psql` are is said there. */
export const commandLines: Readonly<Record<string, readonly string[]>> = {
	client: [
		`client -q "select 1, 'a', [1,2]"`,
		'client -q "select nope"',
		'client -q "selec 1"',
		'client -q "select 1; select 2"',
		'client -nq "select 1; select 2"',
		'client -nmq "select 1; select nope; select 2"',
		'client -n --ignore-error -q "select 1; select nope; selec 5; select 2"',
		'client -q "select 1 format Nope"',
		'client -nq "select 1 format Nope; select 2"',
		'client --format JSONEachRow -q "select number, to_string(number) as s from numbers(3)"',
		'client -E -q "select number, to_string(number) as s from numbers(3)"',
		'client -f PrettyCompact -q "select number, to_string(number) as s from numbers(3)"',
		'client -q "select number from numbers(3) format JSON" | grep -v elapsed',
		'echo "select 5" | client',
		String.raw`printf 'select 5;\nselect 6;' | client -n`,
		`client --echo -nq "select 1; -- one
select 2 -- two
; select 3"`,
		'client -t -q "select 1"',
		"client --version",
		"client --nope",
		"client select",
		'client --max_thread=1 -q "select 1"',
		'client --password a --password b -q "select 1"',
		'client --progress=x -q "select 1"',
		"client --query",
		'client --max_threads=x -q "select 1"',
		`client --max_threads=3 -q "select get_setting('max_threads')"`,
		`client --param_x=5 --param_y "a'b" -q "select {x:int}, {y:string}"`,
		'client --database nope -q "select 1"',
		'client --database system -q "select current_database()"',
		'client --user nobody -q "select 1"',
		'client --query_id srv_abc -q "select query_id()"',
		'proton client --port 1 -q "select 1"',
		'proton client --host nope.invalid -q "select 1"',
		'proton client --host nope.invalid --host localhost --port $native -q "select 1"',
		'proton client --port $web -q "select 1"',
		`client -Tnq "-- Tags: no-x
-- no-y
select 1;
select nope; -- { serverError 47 }
select nope; -- { serverError 48 }
select 3;"`,
		'client -Tnq "select 1; -- { serverError 47 }"',
		`client -Tnq "selec 1; -- { clientError 62 }
select 2;
selec 1; -- { clientError 63 }"`,
		`client -Tnq "select 1; -- { echoOn }
select 2;
-- { echoOff }
select 3;"`,
		`client -Tnq "select nope; -- { serverError UNKNOWN_IDENTIFIER }
select 1 format Nope; -- { clientError UNKNOWN_FORMAT }
select 4"`,
		'client -q ""',
		'client -q "-- nothing"',
		'client -nq "-- nothing"',
		'client -q "exit"',
		"echo 'select 7; select 8' > q1.sql; echo 'select 9' > q2.sql; client --queries-file q1.sql q2.sql",
		"client --queries-file nope.sql",
		'client --queries-file q1.sql -q "select 1"',
		'client -q "select 1 from system.nope"',
		'client -q "select throw_if(number = 5) from numbers(10)"',
		'client --extremes=1 -q "select number, count() from numbers(3) group by number with totals order by number"',
		'client -q "select sleep(0.1) format Null"',
		'client --external --file=a.tsv --name=t --structure="a int, b string" -q "select * from t order by a"',
		'cat a.tsv | client --external --file=- --types="int, string" -q "select _1, _2 from _data order by _1"',
		'client --external --file=a.tsv --name=t -q "select * from t"',
		'client --external --name=t -q "select * from t"',
		'client --pager "sed s/1/one/" -q "select 1"',
		'client --progress=err -q "select 1" 2>&1 | wc -l',
		`client -q "select 'é', char(255)" | xxd`,
		'client -q "select 1" --max_result_rows=1 --result_overflow_mode=break',
		'client -q "set max_threads = 5"',
		`client -nq "set max_threads = 5; select get_setting('max_threads'); use system; select current_database(); select count() > 0 from settings"`,
		`client -nq "create temporary stream srv_tmp (a int) engine=Memory; insert into srv_tmp values (1), (2); select * from srv_tmp order by a; insert into srv_tmp format TSV 7
select sum(a) from srv_tmp; insert into srv_tmp values (4); select 1"`,
		'client -q "select sum(number) from numbers(100000)"',
		'client -q "select number % 3 as k, count() as c from numbers(10) group by k with totals order by k settings extremes=1" --format Pretty',
		'client -q "select number % 3 as k, count() as c from numbers(10) group by k with totals order by k settings extremes=1 format JSON" | grep -v elapsed',
		'client -q "select * from numbers(100) limit 3 format JSONCompact" | grep -v elapsed',
		String.raw`client -q "select {x:string} as s, {n:uint8} + 1 as n" --param_x "a'b\\c" --param_n 5`,
		'client -q "select 1; select 2; select 3" -n',
		'client -q "insert into srv_nope values (1)"',
		'client -q "select sleep(0.2), 1"',
		'client -q "select 1 format Native" | od -c',
		'client -q "use system; select current_database()" -n',
		`client -q "set max_threads = 3; select get_setting('max_threads')" -n`,
		`client -q "select get_setting('max_block_size'), get_setting('query_mode')"`,
		'client -q "select 1" --max_threads 2 --no_such_option 1',
		'client -q "select 1 settings no_such = 1"',
		'client -q "select current_user(), version(), timezone(), uptime() >= 0"',
		`client -q "select to_uint128(5), to_uuid('00000000-0000-0000-0000-000000000001'), to_ipv4('1.2.3.4'), map('a', 1), [null, 1], tuple(1, 'x')"`,
		`client -q "select cast('a', 'low_cardinality(string)') as x, to_type_name(x)" --low_cardinality_allow_in_native_format 0`,
		`client -q "select to_fixed_string('abc', 5), to_decimal64(1.5, 3), to_date('2024-01-01'), to_datetime64('2024-01-01 00:00:00.123', 3, 'UTC')"`,
		`client -q "kill query where query_id = 'nope'"`,
		'client -q "explain select 1"',
		'client --time -q "select 1" | head -1',
		'client -q "select 1" --progress',
		'client -q "select 1" -d nope',
		'client -q "select 1" -d system',
		'client -q "select arrayJoin([1,2])"',
		`client --compression 1 -q "select number, repeat('a', 10) as s from numbers(200000) where number % 50000 = 0"`,
		'client --compression 1 -q "select sum(cityHash64(1)), 1" ',
		'client --compression 1 --network_compression_method zstd -q "select max(number), length(group_array(to_string(number))) from (select number from numbers(100000))"',
		'client --external --file=a.tsv --name=ext --structure "a uint8, b string" -q "select * from ext order by a"',
		'client --external --file=a.tsv --name=ext --structure "a uint8, b string" --compression 1 -q "select sum(a) from ext"',
		'client --send_logs_level trace -q "select 1"',
		'client --print-profile-events --profile-events-delay-ms=-1 -q "select 1" | wc -l',
		'client -q "select sleep(3)"',
		`client -q "insert into function null('a int') select 1"`,
		'client -q "create temporary stream tt (a int); insert into tt (a) values (1), (2); select sum(a) from tt" -n',
		'client -q "select 1; selec; select 2" -n',
		'client -q "select 1; select nope; select 2" -n',
		'client -q "select 1; select nope; select 2" -n --ignore-error',
		`client -q "select number from numbers(3) into outfile '/dev/stdout'"`,
		'client -q "select 1 as x format Vertical"',
		'client -q "select inf, nan, -0.0, 1e300, to_float32(1.1)"',
		`client -q "show databases like 'sys%'"`,
		'client -q "select count() > 5 from system.functions"',
		'client --stacktrace -q "select nope" | head -2',
		'client -q "select * from numbers(1000000000000) format Null settings max_execution_time = 1"',
		'client -q "select number from numbers(5) limit 1 offset 2 with ties"',
	],
	inserts: [
		`client -nq "drop stream if exists srv_ins; create stream srv_ins (a int, b string default concat('d', to_string(a)), c date default '2020-01-02') engine=Memory; show create srv_ins"`,
		'client -q "insert into srv_ins (a) values (1), (2)"; client -q "select * from srv_ins order by a"',
		String.raw`client -q "truncate stream srv_ins"; printf '5\tx\t2021-01-01\n6\ty\t2021-01-02\n' | client -q "insert into srv_ins format TSV"; client -q "select * from srv_ins order by a"`,
		String.raw`printf '7,x\n8,y\n' | client -q "insert into srv_ins (a, b) format CSV"; client -q "select * from srv_ins order by a"`,
		'client -q "insert into srv_ins (a, b) format CSV 9,z"; client -q "select * from srv_ins order by a"',
		String.raw`printf '{"a":11}\n{"b":"q","a":12}\n' | client -q "insert into srv_ins format JSONEachRow"; client -q "select * from srv_ins order by a"`,
		`printf '(14, default, default)' | client -q "insert into srv_ins values (13, 'in query', '2022-02-02'),"; client -q "select * from srv_ins order by a"`,
		'client -q "insert into srv_ins values"',
		'client -q "insert into srv_ins values (1, 2"',
		`client -q "insert into srv_ins values ('x', 2, 3)"`,
		String.raw`printf 'x\ty\tz\n' | client -q "insert into srv_ins format TSV"`,
		String.raw`printf '1\ty\n' | client -q "insert into srv_ins format TSV"`,
		'client -q "insert into srv_nope values (1)"',
		'client -q "insert into srv_ins (nope) values (1)"',
		`client -nq "insert into srv_ins (a) values (20); insert into srv_ins (a) values (21) ; select count() from srv_ins; insert into srv_ins (a) format TSV 22
select count() from srv_ins"`,
		`client -Tnq "insert into srv_ins (a) values ('x'); -- { clientError 53 }
insert into srv_ins (nope) values (1); -- { serverError 16 }
select 1"`,
		'client -q "insert into srv_ins (a) select 30"; client -q "select count() from srv_ins"',
		String.raw`client -q "truncate stream srv_ins"; printf '40\n41\n' > i.tsv; client -q "insert into srv_ins (a) from infile 'i.tsv' format TSV"; client -q "select * from srv_ins order by a"`,
		String.raw`printf '50\n51\n' | gzip > i.tsv.gz; client -q "insert into srv_ins (a) from infile 'i.tsv.gz'"; client -q "select count() from srv_ins"`,
		`client -q "insert into srv_ins (a) from infile 'nope.tsv'"`,
		`client -q "insert into srv_ins (a) from infile 'i.x'"`,
		`client -q "insert into srv_ins (a) from infile 'a.tsv' format TSV"`,
		String.raw`printf '5\n' | client -q "insert into srv_ins (a) select x + 1 from input('x int') format TSV"; client -q "select max(a), count() from srv_ins"`,
		'client --async_insert=1 --wait_for_async_insert=1 -q "insert into srv_ins (a) values (99)"; client -q "select max(a) from srv_ins"',
		'client --compression=1 -q "select sum(number) from (select number from numbers(100000))"',
		`client --compression=1 -q "select number, repeat('x', 100) from numbers(100000)" | md5sum`,
		`client -q "select number, repeat('x', 100) from numbers(100000)" | md5sum`,
		'seq 100000 | client --compression=1 -q "insert into srv_ins (a) format TSV"; client -q "select sum(a), count() from srv_ins"',
		'client -q "truncate stream srv_ins"; client -q "select * from srv_ins"',
		'client -q "select * from srv_ins format JSON" | grep -v elapsed',
		'client -q "select * from srv_ins format CSVWithNames"',
		'client --format=XML -q "select 1 as x, null as y" | grep -v elapsed',
		'client -q "select number from numbers(5) limit 2 format JSONCompact" | grep -v elapsed',
		`client -q "select now() - now(), to_datetime('2020-01-01 00:00:00'), timezone()"`,
		'client --use_client_time_zone=1 -q "select to_datetime(0)"',
		`client -q "select to_datetime(0, 'Asia/Tokyo'), to_datetime(0)"`,
		'client -q "explain select 1"',
		'client -q "show databases" | grep -c system',
		'client -q "describe srv_ins"',
		`client --multiquery --multiline --query "
select
  1
;

/* a */ select 2 /* b */; -- c
"`,
		'client -nq "select 1;;; select 2;"',
		`client -nq "select 'a;b'; select 2"`,
		'client --stacktrace -q "select nope" 2>&1 | head -4',
		'client -nq "select 1; select 1 from x x x; select 3"',
		'client --verbose -q "select 1"',
		'client --max_rows_to_read=5 -q "select * from numbers(100)"',
		'client --send_logs_level=trace -q "select 1"',
		`client -q "select * from (select number, array_map(x -> x * 2, range(number)) as r, map('a', number) as m, tuple(1, 'x') as t, to_nullable(3) as n, cast('a' as low_cardinality(string)) as l from numbers(3)) format Vertical"`,
		'client -q "select 1 as a, 2 as a, 3"',
		'client -q "drop stream srv_ins"',
		`client -q "kill query where query_id = 'nope'"`,
		'interrupted -q "select sleep(1), number from numbers(10) settings max_block_size=1"',
		'client --param_x=5 -q "select {y:int}"',
		"client --help | grep -c multiquery",
		'client -q "select 1" --query_id=srv_1 --log_comment abc --connect_timeout 5',
		'client -mn -q "set param_a = 5; select {a:int}"',
		'client --receive_timeout=1 -q "select sleep(2.5)" ',
		'client -q "drop stream if exists srv_t1"',
		`client -q "create stream srv_t1 (a uint64, b string default concat('d', to_string(a)), c low_cardinality(string), d nullable(datetime('UTC')), e array(tuple(x uint8, y string))) engine = MergeTree order by a"`,
		`client -q "insert into srv_t1 (a, c, d, e) values (1, 'lc', '2024-01-02 03:04:05', [(1, 'q')]), (2, 'lc2', null, [])"`,
		'client -q "select * from srv_t1 order by a"',
		'client -q "select * from srv_t1 order by a format JSONEachRow"',
		`client -q "insert into srv_t1 (a, c) select number, 'n' from numbers(5)"`,
		'client -q "select count(), sum(a) from srv_t1"',
		String.raw`client -q "insert into srv_t1 (a, c) format JSONEachRow {\"a\": 77, \"c\": \"json\"}"`,
		'client -q "select a, b, c from srv_t1 where a = 77"',
		'client -q "insert into srv_t1 (nope) values (1)"',
		`client -q "insert into srv_t1 (a) values ('x')"`,
		'client -q "select * from srv_t1 order by a format Null"',
		'client -q "show create srv_t1"',
		'client -q "describe srv_t1"',
		'client -q "exists stream srv_t1"',
		'client -q "drop stream srv_t1"',
		'client -q "drop stream if exists srv_t2"',
		'client -q "create stream srv_t2 (a uint64, b string)"',
		`client -q "insert into srv_t2 (a, b) values (1, 'x') (2, 'y')"`,
		'client -q "insert into srv_t2 (a, b) format TSV" < a.tsv',
		'sleep 5; client -q "select a, b from table(srv_t2) order by a, b"',
		'client -q "drop stream srv_t2"',
	],
	psql: [
		`psql -e <<'END'
select 1;
END`,
		`psql -e <<'END'
select 1 as a, 'x' as b, null as c, 1.5 as d, to_decimal32('1.20', 2) as e, to_date('2024-01-02') as f, to_datetime('2024-01-02 03:04:05') as g, to_datetime64('2024-01-02 03:04:05.678', 3, 'UTC') as h, to_uuid('61f0c404-5cb3-11e7-907b-a6006ad3dba0') as i, true as j;
END`,
		`psql -e <<'END'
select [1,2,3] as arr, (1,'a') as tup, map_cast('a', 1) as m, to_int8(-5) as i8, to_uint64(18446744073709551615) as u64, to_int256(5) as i256, to_float32(1.1) as f32, to_nullable(5) as n;
END`,
		`psql -e <<'END'
select number, to_string(number) from numbers(5);
END`,
		`psql -e <<'END'
select number from numbers(3);
END`,
		`psql -e <<'END'
select 1 as a, 'multi
line' as b;
END`,
		`psql -e <<'END'
select * from no_such_table;
END`,
		`psql -e <<'END'
select 1 +;
END`,
		`psql -e <<'END'
select throw_if(number = 3, 'boom') from numbers(5);
END`,
		`psql -e <<'END'
select 1; select 2; select 'a;b';
END`,
		`psql -e <<'END'
begin;
END`,
		`psql -e <<'END'
select 1;
END`,
		`psql -e <<'END'
commit;
END`,
		`psql -e <<'END'
rollback;
END`,
		`psql -e <<'END'
set max_threads = 2;
END`,
		`psql -e <<'END'
select value from system.settings where name = 'max_threads';
END`,
		`psql -e <<'END'
set no_such_setting = 1;
END`,
		`psql -e <<'END'
create stream if not exists srv_pg (i int32, s string, f float64);
END`,
		`psql -e <<'END'
insert into srv_pg (i, s, f) values (1, 'one', 1.5), (2, 'two', 2.5);
END`,
		`psql -e <<'END'
insert into srv_pg (i, s) select 3, 'three';
END`,
		`psql -e <<'END'
select sleep(1);
END`,
		`psql -e <<'END'
select i, s, f from table(srv_pg) order by i;
END`,
		`psql -e <<'END'
select i, s from table(srv_pg) where s = 'zzz';
END`,
		`psql -e <<'END'
show create stream srv_pg;
END`,
		`psql -e <<'END'
describe srv_pg;
END`,
		`psql -e <<'END'
exists stream srv_pg;
END`,
		`psql -e <<'END'
explain select 1;
END`,
		`psql -e <<'END'
show databases like 'def%';
END`,
		String.raw`printf 'copy srv_pg (i, s, f) from stdin;\n4\tfour\t4.5\n\\.\n' | psql`,
		`psql -e <<'END'
copy (select 1) to stdout;
END`,
		`psql -e <<'END'
select $1;
END`,
		`psql -e <<'END'
prepare p as select 1;
END`,
		`psql -e <<'END'
execute p;
END`,
		String.raw`psql -c '\d'`,
		String.raw`psql -c '\dt'`,
		String.raw`psql -c '\l'`,
		String.raw`psql -c '\conninfo'`,
		`psql -e <<'END'
drop stream srv_pg;
END`,
		String.raw`psql -e <<'END'
select '😀' as emoji, 'tab	x' as t, '\N' as n, '' as empty;
END`,
		`psql -e <<'END'
select number from numbers(100000) format Null;
END`,
		`psql -e <<'END'
select version();
END`,
		`psql -x -c "select 1 as a, 'multi
line' as b"`,
		'psql -t -c "select number from numbers(3)"',
	],
	tls: [
		'client --config-file $certificates/accept.xml --secure -q "select 1"',
		'client --config-file $certificates/reject.xml --secure -q "select 1"',
		'client --config-file $certificates/none.xml --secure -q "select 1"',
		'client --config-file $certificates/known.xml --secure -q "select 1"',
		`client --config-file $certificates/none.xml --secure -q "select get_server_port('tcp.port') = $native, tcp_port() = $native"`,
		'client --config-file $certificates/none.xml --secure -q "select number from numbers(3000000)" | md5sum',
		'client -q "select 1"',
		'for answer in y n ""; do echo "$answer" | client --secure -q "select 1"; done',
		'PGSSLMODE=disable PGSSLROOTCERT=$certificates/server.crt psql -Atc "select 1"',
		'PGSSLMODE=require PGSSLROOTCERT=$certificates/server.crt psql -Atc "select 1"',
		'PGSSLMODE=verify-full PGSSLROOTCERT=$certificates/server.crt psql -Atc "select 1"',
		String.raw`PGSSLMODE=require psql -c '\conninfo'`,
	],
};
