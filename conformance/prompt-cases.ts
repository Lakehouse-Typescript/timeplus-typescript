/** Keys that `prompt.ts` presses in the clients: one text after the other, with a look at the screens after each. */
export interface Conversation {
	/** More options for the client. */
	readonly options?: string;
	readonly keys: readonly string[];
}

const long = `select '${"0123456789".repeat(13)}'`;

export const conversations: Readonly<Record<string, Conversation>> = {
	basic: {
		keys: [
			"select 1\r",
			"select nope\r",
			"\r",
			"  \r",
			"selec 1\r",
			"show databases;\r",
			"\\l\r",
			"\\c system\r",
			"select current_database()\r",
			"\\?\r",
			"select 5\\G\r",
			"exit\r",
		],
	},
	lines: {
		keys: [
			"select 1,\\\r",
			"2\r",
			"select 3\r",
			"\x1b[A",
			"\x1b[A",
			"\x1b[A",
			"\x1b[B",
			"\x01",
			"\x05",
			"\x03",
			"a\\\r",
			"b\x03",
			"\\\r",
			"select 4\r",
		],
	},
	multiline: {
		options: "--multiline",
		keys: ["select 1,\r", "2\r", ";\r", "\x1b[A", "\x1b[A", "\r", "select 1; -- x\r", ";\r", "exit;\r"],
	},
	"multiline-plain": {
		options: "--multiline --highlight=0",
		keys: ["select 1,\r", "2\r", ";\r", "\x1b[A", "\x1b[A", "\r", "select 'a', 1.5 as `b`"],
	},
	words: {
		keys: [
			"select one, two  three",
			"\x17",
			"\x1b\x7f",
			"\x19",
			"\x1b[1;5D",
			"X",
			"\x1bb",
			"\x1bf",
			"\x1bd",
			"\x0b",
			"\x15",
			"\x19",
			"\x1by",
			"\x1b[H",
			"\x04",
			"\x1b[3~",
			"\x1bu",
			"\x1bc",
			"\x1bl",
			"\x1b#",
		],
	},
	kills: {
		keys: [
			"abc\x1b\rdef\x1b\rghi",
			"\x1b[A",
			"\x1b[D\x0b",
			"\x19",
			"\x15",
			"\x19",
			"\x0b",
			"\x03",
			"ab c\x1b\rdef",
			"\x15",
			"\x15",
			"\x03",
			"aa\x1b\rb",
			"\x1b\x7f",
			"\x1b\x7f",
			"\x03",
			"x y\x1b\rz",
			"\x1bb",
			"\x1bb",
			"\x1bb",
			"\x03",
			"a b c",
			"\x17",
			"\x17",
			"\x01",
			"\x19",
			"\x05",
			"\x19",
			"q\x15",
			"\x19\x1by",
			"\x1by",
		],
	},
	history: {
		keys: [
			"select 11\r",
			"select 22\r",
			"show databases\r",
			"\x12",
			"sel",
			"\x12",
			"\x12",
			"\x1b[C",
			"\x03",
			"sel\x1bp",
			"\x1bp",
			"\x1bn",
			"\x03",
			"\x1b<",
			"\x1b>",
			"\x03",
			"\x10",
			"\x10",
			"\x0e",
			"\x0e",
			"\x0e",
			"draft",
			"\x1b[A",
			"\x1b[B",
			"\x15select 11\r",
			"\x1b[A",
			"\x1b[A",
			"\x1b[A",
			"\x1b[A",
			"\x1b[A",
			"\x03",
			"\x12se",
			"\r",
			"\x12se\x07",
			"\x12zzz",
			"\x7f\x7f\x7fsel",
			"\x1b[D",
			"\x03x",
			"\x13",
			"\x03",
			"\x03\x1b.",
			"\x1b.",
			"\x1b.",
			"\x04\x05\x15",
			"\x04",
		],
	},
	long: {
		keys: [
			long,
			"\x1b[H",
			"\x1b[B",
			"\x1b[C".repeat(98),
			"\x1b[C",
			"\x1b[C",
			"\x7f\x7f\x7f",
			"\x05",
			"\x0c",
			"\x03",
			`select '${"x".repeat(90)}`,
			"yy",
			"z",
			"\x7f",
			"\x7f",
			"\x15",
			"\x03",
			`select '${"語".repeat(45)}`,
			"あ",
			"い",
			"う",
			"\x1b[D",
			"\x7f",
			"\x03",
		],
	},
	paste: {
		keys: [
			"\x1b[200~select 1,\n 2;\nselect 5\x1b[201~",
			"\x01",
			"\x15",
			"\x03",
			"\x1b[200~a\tb\x1b[201~",
			"\x03",
			"\x1b[200~select 1\x1b[201~\r",
			"select 1\rselect 2\r",
			"\r",
		],
	},
	colours: {
		keys: [
			'select (1, [2], (3)), 1234567, 12345.678901, "a"."b", 1 = 2, count(*), `x`, @@a, \'x\\\'\', {a}, 1e5, 0x12345678, a::b, x -> y, $$h$$ /* c',
			" */ -- d",
			"\x03select 'abc",
			"', \"abc",
			"\x03select `abc",
			"\x03select 1x ! a",
			"\x03select 'é語', 12345",
			"\x03a <=> b | c || d ; \\G # x ^ $ 'x'",
		],
	},
	complete: {
		keys: [
			"selec",
			"\t",
			"\t",
			"\x15",
			"prewh\t",
			"\x15SEL\t",
			"\x15selEC\t",
			"\x15to_da\t",
			"te_t\t",
			"\t",
			"\x15xx to_dat\x1b[D\x1b[D\t",
			"\x03trunc\t",
			"\x15prewh \x1b[D\t",
			"\x15zzz\t",
			"\x03\t",
			"(prewh\t",
			"\x15proces\t",
		],
	},
	pager: { keys: ["a\t", "y", "\r", " ", "q", "n", "\x15a\t", "n"] },
	misc: {
		keys: [
			"select '日本語', 'éa'",
			"\x1b[D".repeat(7),
			"\x7f",
			"\x03",
			"one\x16\x01",
			"\x03",
			"abc\x14",
			"\x14",
			"\x01\x14",
			"\x03",
			"abc\x01\x1b[2~x",
			"yz1",
			"\x1b[2~2",
			"\x03",
			"one one\x1be",
			"\x03",
			"\x1bx",
			"\x1b[24~",
			"a\x1b",
			"b",
			"\x03",
			"select 1\x1b[H\r",
			"\\i nofile.sql\r",
			"\\d nope\r",
			"\\dx\r",
			" \\l\r",
			"\\l;\r",
			"quit\r",
		],
	},
};

/** Queries whose colours are compared when the client prints them. */
export const colouredQueries = `
select 1 as x, count(*), a.b, [1,2], 'x', {p:string}, x -> x + 1, -1, not 1, 1 in (1,2) from t as u where x = 1 and y between 1 and 2 group by x order by x desc limit 5 settings max_threads = 1
with 1 as a, b as (select 2) select distinct a, b.* from b left join c using (x) prewhere 1 having 2 union all select 3
select a is null, b is not null, c like 'x', not a, a or b, case when a then b else c end, interval 1 day, cast(a, 'int'), a::string, date '2020-01-01', x[1], t.1, a ? b : c, (1, 2), tuple(1), -a, a || b, a % b from (select 1) as z cross join numbers(3) as n
select count() over (partition by a order by b rows between unbounded preceding and current row), sum(x) filter (where y) from tumble(s, now(), 1s) group by window_start emit changelog periodic 1s
select * from table(s) limit 1 by a limit 2 offset 3
select columns('a'), * except (a, b), * replace (1 as a) from t
create stream s1 (${"`"}a${"`"} int32 default 1, b string codec(ZSTD(1)), c nullable(datetime64(3, 'UTC')) comment 'x', index i a type minmax granularity 1) engine = Stream(1, 1, rand()) order by a ttl to_datetime(a) + interval 1 day settings x = 1
create materialized view if not exists v into s1 as select a, count() as c from s2 group by a
insert into t (a, b) values (1, 2)
insert into t select 1
show streams from system like 'a%'
describe t
alter stream t add column a int, drop column b, modify setting x = 1, delete where a = 1
drop stream if exists a.b sync
explain pipeline select 1
set max_threads = 1, x = 'a'
use system
show create stream t
exists stream t
system flush logs
kill query where query_id = 'x' sync
optimize stream t final
create function f(x) as x + 1
grant select on *.* to a
select 1 format JSON
select 1 into outfile 'a' format CSV
rename stream a to b
truncate stream a
create database d engine = Atomic
select ${"`"}select${"`"}, ${"`"}a b${"`"}, "x" from ${"`"}t t${"`"}
select sum_if(a, b) as s, quantile(0.5)(x), to_string(1.5), true, null, 1e3 from t array join a as b where a global in (select 1) and b not in (1) and not (c not like 'x')
select any(x) from s inner join d as dd on (s.a = dd.a) and (s.b < dd.b) where _tp_time > now() - 1h settings seek_to = 'earliest'
create external stream e (raw string) settings type='kafka', brokers='x', topic='t'
create dictionary d (a uint64, b string default 'x') primary key a source(clickhouse(host 'x' port 1)) lifetime(min 1 max 2) layout(flat())
create user u identified with plaintext_password by 'x' settings max_threads = 1
show processlist
`
	.split("\n")
	.filter((line) => line !== "");
