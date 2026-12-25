/** Requests for `http-requests.ts`. */

export interface RawRequest {
	readonly name: string;
	/** Each character is a byte. */
	readonly text: string;
	/** After so many milliseconds without news the answer is what has come. */
	readonly quiet?: number;
	/** After so many milliseconds the answer is what has come in any case. */
	readonly most?: number;
}

type Named = readonly [name: string, text: string];

const proton = `Authorization: Basic ${btoa("proton:proton@t+")}\r\n`;

function get(path: string, headers = "", user = proton): string {
	return `GET ${path} HTTP/1.1\r\nHost: localhost\r\n${user}${headers}\r\n`;
}

/** The body has only characters of ASCII. */
export function post(path: string, body: string, headers = "", user = proton): string {
	return `POST ${path} HTTP/1.1\r\nHost: localhost\r\n${user}Content-Length: ${body.length}\r\n${headers}\r\n${body}`;
}

const query = (sql: string, more = ""): string => `/?${more}query=${encodeURIComponent(sql)}`;

/** A form with the headers of its parts and their contents. */
function form(path: string, parts: readonly (readonly [header: string, content: string])[]): string {
	const texts = parts.map(([header, content]) => `--XbX\r\nContent-Disposition: form-data; ${header}\r\n\r\n${content}\r\n`);
	return post(path, `${texts.join("")}--XbX--\r\n`, "Content-Type: multipart/form-data; boundary=XbX\r\n");
}

/** Ways to ask, wrong ones too. */
const queries: readonly Named[] = [
	["root", get("/")],
	["head root", get("/").replace("GET", "HEAD")],
	["ping", get("/ping")],
	["proton ping", get("/proton/ping")],
	["timeplusd ping", get("/timeplusd/ping")],
	["replicas", get("/replicas_status")],
	["not found", get("/nope")],
	["post not found", post("/nope", "select 1")],
	["put", post("/", "select 1").replace("POST", "PUT")],
	["delete", get("/").replace("GET", "DELETE")],
	["options", get("/").replace("GET", "OPTIONS")],
	["select get", get(query("select 1 as a"))],
	["select post", post("/", "select 1 as a")],
	["query and body", post(query("select 1"), ", 2")],
	["head query", get(query("select 1 as a")).replace("GET", "HEAD")],
	["json", post("/", "select 1 as a format JSONEachRow")],
	["default format", post("/?default_format=CSVWithNames", "select 1 as a, 'x' as b")],
	["syntax", post("/", "selec 1")],
	["unknown id", post("/", "select nope")],
	["bad table", post("/", "select * from srv_nope")],
	["runtime", post("/", "select throw_if(number=3) from numbers(5)")],
	["bad password", get("/?query=select%201&user=proton&password=x", "", "")],
	["no user", get("/?query=select%201&user=nope", "", "")],
	["both", get("/?query=select%201&user=proton")],
	["bearer", get("/?query=select%201", "Authorization: Bearer x\r\n", "")],
	["headers of user", get("/?query=select%201", "X-Timeplus-User: proton\r\nX-Timeplus-Key: proton@t+\r\n", "")],
	["default user", get("/?query=select%20current_user()", "", "")],
	["get ddl", get(query("create stream srv_x (a int)"))],
	["get insert", get(query("insert into srv_x values (1)"))],
	["no length", `POST / HTTP/1.1\r\nHost: x\r\n${proton}\r\n`],
	["chunked", `POST / HTTP/1.1\r\nHost: x\r\n${proton}Transfer-Encoding: chunked\r\n\r\n4\r\nsele\r\n8\r\nct 1 + 1\r\n0\r\n\r\n`],
	["expect", post("/", "select 5", "Expect: 100-continue\r\n")],
	["http10", `GET /?query=select%201 HTTP/1.0\r\n${proton}\r\n`],
	["http10 ka", `GET /?query=select%201 HTTP/1.0\r\nConnection: keep-alive\r\n${proton}\r\n`],
	["close", get("/?query=select%201", "Connection: close\r\n")],
	["pipelined", get("/?query=select%201") + get("/?query=select%202")],
	["setting", get(query("select get_setting('max_threads')", "max_threads=2&"))],
	["bad setting", get("/?nope=2&query=select%201")],
	["param", get(query("select {x:uint8}", "param_x=5&"))],
	["qid", get(query("select query_id()", "query_id=srv_q1&"))],
	["qid head", get(query("select query_id()"), "X-Timeplus-Query-Id: srv_q2\r\n")],
	["origin", get("/?query=select%201", "Origin: x\r\n")],
	["origin cors", get("/?add_http_cors_header=1&query=select%201", "Origin: x\r\n")],
	["wait", get("/?wait_end_of_query=1&query=select%201")],
	[
		"progress",
		get(
			query(
				"select max(sleep(0.06)) from numbers(5) settings max_block_size=1",
				"send_progress_in_http_headers=1&http_headers_progress_interval_ms=50&",
			),
		),
	],
	["late error", post("/", "select throw_if(number=300000) from numbers(400000) settings max_block_size=1000")],
	["late error wait", post("/?wait_end_of_query=1", "select throw_if(number=300000) from numbers(400000) settings max_block_size=1000")],
	["empty", get("/?query=")],
	["empty post", post("/", "")],
	["db", get(query("select current_database()", "database=system&"))],
	["bad db", get("/?database=srv_nope&query=select%201")],
	["set", post("/", "set max_threads=1")],
	["null fmt", post("/", "select 1 format Null")],
	["gzip", get(query("select 1"), "Accept-Encoding: gzip\r\n")],
	["gzip on", get(query("select 1", "enable_http_compression=1&"), "Accept-Encoding: gzip, deflate\r\n")],
	["session", get("/?session_id=srv_s1&session_check=1&query=select%201")],
	["session timeout", get("/?session_id=srv_s1&session_timeout=99999&query=select%201")],
	["session timeout bad", get("/?session_id=srv_s1&session_timeout=x&query=select%201")],
	["play", get("/play")],
	["dashboard", get("/dashboard")],
	["js", get("/js/uplot.js")],
	["stacktrace", get("/?stacktrace=1&query=nope")],
	["garbage", "HELLO\r\n\r\n"],
	["query path", get("/query?query=select%201")],
	["bad url", get("/?query=select%2")],
];

/** Rows that are sent, sessions, forms with tables, and settings of answers. */
const data: readonly Named[] = [
	["mk", post("/", "create stream srv_h1 (a uint8, b string default 'dd') engine=Memory")],
	["mk again", post("/", "create stream srv_h1 (a uint8) engine=Memory")],
	["ins values", post("/", "insert into srv_h1 (a, b) values (1, 'x'), (2, 'y')")],
	["ins query body", post(query("insert into srv_h1 (a) format TSV"), "3\n4\n")],
	["ins json", post("/", 'insert into srv_h1 (a) format JSONEachRow\n{"a":5}\n{"a":6}')],
	["ins empty", post(query("insert into srv_h1 (a) format TSV"), "")],
	["ins bad", post(query("insert into srv_h1 (a) format TSV"), "3\nx\n")],
	["ins select", post("/", "insert into srv_h1 (a) select 9")],
	["ins progress", post("/?send_progress_in_http_headers=1", "insert into srv_h1 (a) select 9")],
	["sel", post("/", "select a, b from srv_h1 order by a")],
	["drop", post("/", "drop stream srv_h1")],
	["ext", form(`${query("select * from t order by x")}&t_structure=x%20uint8`, [['name="t"; filename="t"', "3\n1"]])],
	["ext types", form(`${query("select * from t order by _1")}&t_types=uint8,string`, [['name="t"; filename="t"', "3\ta\r\n1\tb\r\n"]])],
	["ext fmt", form(`${query("select * from t")}&t_structure=x%20uint8&t_format=CSV`, [['name="t"; filename="t"', "3"]])],
	["ext none", form(query("select * from t"), [['name="t"; filename="t"', "3"]])],
	[
		"ext field query",
		form("/", [
			['name="query"', "select "],
			['name="param_y"', "7"],
			['name="query"', "{y:uint8}"],
		]),
	],
	["ext in", form(`${query("select 3 in t, count() from t")}&t_types=uint8`, [['name="t"; filename="t"', "3\n4\n"]])],
	["s1", get(query("create temporary stream tt (a int)", "session_id=srv_s2&"))],
	["s1p", post("/?session_id=srv_s2", "create temporary stream tt (a int)")],
	["s2", post("/?session_id=srv_s2", "insert into tt (a) values (4)")],
	["s3", post("/?session_id=srv_s2&session_check=1", "select a from tt")],
	["s4", post("/?session_id=srv_s2", "set max_threads = 3")],
	["s5", post("/?session_id=srv_s2", "select get_setting('max_threads')")],
	["s6", get("/?session_id=srv_s2&session_check=1&query=select%201&user=default", "", "")],
	["s no temp", post("/", "create temporary stream tt (a int)")],
	["use", post("/", "use system")],
	["compress", post("/?compress=1", "select 1")],
	["compress err", post("/?compress=1", "select nope")],
	[
		"json totals",
		post(
			"/",
			"select number%2 as k, count() from numbers(4) group by k with totals order by k format JSON settings output_format_write_statistics=0",
		),
	],
	["exc in format", post("/?http_write_exception_in_output_format=1", "select throw_if(number=2) as t from numbers(4) format JSON")],
	[
		"exc in format eachrow",
		post(
			"/?http_write_exception_in_output_format=1",
			"select throw_if(number=2) as t from numbers(4) settings max_block_size=1 format JSONEachRow",
		),
	],
	["exc json", post("/?http_write_exception_in_output_format=0", "select throw_if(number=2) as t from numbers(4) format JSON")],
	["multi", post("/", "select 1; select 2")],
	["semi", post("/", "select 1;")],
	["comment", post("/", "-- c\nselect 1 -- d")],
	["outfile", post("/", "select 1 into outfile 'x'")],
	["native", post("/", "select 1 as a format Native")],
	["native rev", post("/?client_protocol_version=54473", "select 1 as a format Native")],
	["pretty", post("/?enable_http_compression=0", "select 1 as a format Pretty")],
	["xml", post("/", "select 1 as a format XML settings output_format_write_statistics=0")],
	["show", post("/", "show databases like 'defa%'")],
	["exists", post("/", "exists stream nope")],
	["explain", post("/", "explain syntax select 1")],
	["readonly set", get("/?readonly=1&max_threads=3&query=select%201")],
	["readonly 0", get("/?readonly=0&query=select%201")],
	["post readonly", post("/?readonly=1", "create stream srv_hh (a int)")],
	["get set readonly", get("/?readonly=2&max_threads=3&query=select%201")],
	["quota", get("/?quota_key=a&query=select%201", "X-Timeplus-Quota: b\r\n")],
	["fmt header", get("/?query=select%201", "X-Timeplus-Format: CSV\r\nX-Timeplus-Database: system\r\n")],
	["bad fmt", get("/?default_format=Nope&query=select%201")],
	["bad fmt2", get("/?query=select%201%20format%20Nope")],
	["limit rows", post("/?max_result_rows=2", "select number from numbers(10)")],
	["buffer", post("/?buffer_size=3000000", "select throw_if(number=300000) from numbers(400000) settings max_block_size=1000")],
	["timeout", post("/?max_execution_time=1", "select count() from numbers(1000000000000)")],
	["stream qid dup", get("/?query_id=&query=select%201")],
	["parquet", post("/", "select 1 as a format Parquet")],
	["set session tz", get(query("select now() > 0, timezone()", "session_timezone=Asia/Tokyo&"))],
	["enc body", post("/", "x", "Content-Encoding: gzip\r\n")],
	["bad enc", post("/", "x", "Content-Encoding: foo\r\n")],
	["bad decompress", post("/?decompress=1", "select 1")],
	["wrong bool", get("/?wait_end_of_query=x&query=select%201")],
	["bad header", "GET / HTTP/1.1\r\nBad Header\r\n\r\n"],
	["system", post("/", "system flush logs")],
	["kill", post("/", "kill query where query_id='nope'")],
	["describe", post("/", "describe (select 1 as a)")],
	["progress ins", post("/?send_progress_in_http_headers=1&wait_end_of_query=1", "select count() from numbers(1000000)")],
];

/** Queries that have no rows yet: which bytes of the answer come at once. */
const silentQueries = [
	"select i from srv_silent limit 3",
	"select count() from srv_silent",
	"select i from srv_silent union all select i from srv_silent",
	"select i from (select i from srv_silent limit 3)",
	"select i from srv_silent order by i limit 3",
	"select i, count() from srv_silent group by i limit 2",
	"select window_start, count() from tumble(srv_silent, 5s) group by window_start",
	"select i from srv_silent limit 1 by i",
	"select distinct i from srv_silent",
	"select i from srv_silent limit 3 offset 1",
	"select i from srv_silent settings output_format_json_array_of_rows=1 format JSONEachRow",
	"select i from srv_silent emit changelog",
];
const silentFormats =
	"TabSeparated TabSeparatedWithNamesAndTypes CSVWithNames JSON JSONCompact JSONEachRow JSONStrings XML Native RowBinaryWithNames Vertical Values JSONColumns Markdown Parquet ArrowStream Null SQLInsert Template";
const silent: readonly Named[] = [
	["make a stream", post("/", "create stream srv_silent (i int, s string)")],
	...silentFormats.split(" ").map((format): Named => [format, post("/", `select i, s from srv_silent format ${format}`)]),
	...silentQueries.map((sql): Named => [sql, post("/?default_format=CSVWithNames", sql)]),
	["until the end", post("/?default_format=CSVWithNames&wait_end_of_query=1", "select i from srv_silent")],
	["compressed", post("/?enable_http_compression=1", "select i from srv_silent", "Accept-Encoding: gzip\r\n")],
	["drop it", post("/", "drop stream srv_silent")],
];

function named(all: readonly Named[]): RawRequest[] {
	return all.map(([name, text]) => ({ name, text }));
}

export const requests: Readonly<Record<"queries" | "data" | "silent", readonly RawRequest[]>> = {
	queries: named(queries),
	data: named(data),
	silent: named(silent).map((request) => ({ ...request, most: 1000 })),
};
