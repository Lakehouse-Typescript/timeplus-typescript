import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import { after, before, test } from "node:test";
import { runClient, splitArguments } from "../../src/client/client.ts";
import { describeSyntaxError } from "../../src/client/errors.ts";
import { runLocal } from "../../src/client/local.ts";
import { clientOptions, readOptions, settingOptions } from "../../src/client/options.ts";
import { outputs } from "../../src/client/result-output.ts";
import { endWithComment, readHints, skipQuery, tagsLength } from "../../src/client/script.ts";
import { StandardInput } from "../../src/client/stdin.ts";
import { startServer, type TestServer } from "./support.ts";

let server: TestServer;
let folder: string;

before(async () => {
	server = await startServer();
	folder = mkdtempSync(join(tmpdir(), "client-test-"));
});
after(async () => {
	await server.stop();
	rmSync(folder, { recursive: true });
});

interface Ended {
	readonly out: string;
	readonly error: string;
	readonly code: number;
}

/** Runs a program of the command line in this process, and keeps what it writes. */
async function run(main: typeof runClient, args: readonly string[], text = ""): Promise<Ended> {
	const parts: Record<"out" | "error", Buffer[]> = { out: [], error: [] };
	for (const name of ["out", "error"] as const) {
		outputs[name] = new Writable({
			write: (part: Buffer, _encoding, done) => {
				parts[name].push(part);
				done();
			},
		});
	}
	const code = await main(args, new StandardInput(Readable.from(text === "" ? [] : [Buffer.from(text)])));
	return { out: Buffer.concat(parts.out).toString(), error: Buffer.concat(parts.error).toString(), code };
}

const client = (args: readonly string[], input?: string): Promise<Ended> => run(runClient, ["--port", String(server.tcp), ...args], input);

test("options can be short, shortened, joined and settings", () => {
	const options = [...clientOptions, ...settingOptions()];
	const given = readOptions(
		["-nmq", "select 1", "--max_threads=3", "--queries-file", "a", "b", "--ignore-e", "-f", "CSV", "-uproton"],
		options,
	);
	assert.deepEqual(Object.fromEntries(given), {
		multiquery: [],
		multiline: [],
		query: ["select 1"],
		max_threads: ["3"],
		"queries-file": ["a", "b"],
		"ignore-error": [],
		format: ["CSV"],
		user: ["proton"],
	});
	const refuses = (args: string[], message: string): void => assert.throws(() => readOptions(args, options), { message });
	refuses(["--nope"], "Unrecognized option '--nope'. Maybe you meant ['--name']");
	refuses(["select"], "Positional options are not supported.");
	refuses(["--password=a", "--password=b"], "option '--password' cannot be specified more than once");
	refuses(["--progress=x"], "the argument for option '--progress' is invalid");
	refuses(["--query"], "the required argument for option '--query' is missing");
	refuses(
		["--max_thread=1"],
		"option '--max_thread=1' is ambiguous and matches '--max_threads', and '--max_threads_for_annoy_index_creation'",
	);
	refuses(["--verbose"], "option '--verbose' is ambiguous and matches different versions of '--verbose'");
});

test("hosts, parameters and external tables are taken out of the arguments", () => {
	const split = splitArguments(
		"-h a --port 1 --host=b --port=2 --param_x=5 --param_y z --external --file=- --types=int --query q".split(" "),
	);
	assert.deepEqual(split.hosts, [
		["-h", "a", "--port", "1"],
		["--host=b", "--port=2"],
	]);
	assert.deepEqual(
		[...split.parameters],
		[
			["x", "5"],
			["y", "z"],
		],
	);
	assert.deepEqual(split.external, [["--file=-", "--types=int"]]);
	assert.deepEqual(split.common, ["--query", "q"]);
});

test("comments around queries", () => {
	const script = "select ';' /* ; */; ; -- { serverError 47 }\nselect 2";
	assert.equal(skipQuery(script, 0), 19);
	assert.equal(endWithComment(script, 18), 43);
	assert.equal(endWithComment("select 1; /* a */ select 2", 8), 9);
	assert.deepEqual(readHints(script.slice(0, 43)), { serverError: 47, clientError: 0, echo: undefined });
	assert.deepEqual(readHints("-- { echoOn }\nselect 1; -- { clientError SYNTAX_ERROR }"), { serverError: 0, clientError: 62, echo: true });
	assert.equal(tagsLength("-- Tags: long\n-- more\nselect 1"), 22);
	assert.equal(tagsLength("-- more\nselect 1"), 0);
});

test("syntax errors for people have the query with the wrong place", () => {
	assert.equal(
		describeSyntaxError("Syntax error: failed at position 1 ('selec'): selec 1. Expected one of: SELECT", "selec 1"),
		"Syntax error: failed at position 1 ('selec'):\n\n\x1b[41;1ms\x1b[0melec 1\n\nExpected one of: SELECT",
	);
});

test("the client runs queries, sends rows and shows errors", async () => {
	const script = [
		"create stream t (a int, b string default concat('d', to_string(a))) engine = Memory",
		"insert into t (a) values (1), (2) ; insert into t format CSV 3,x\nselect * from t order by a",
		"select nope; -- { serverError 47 }",
		"select {p:string} format JSONEachRow; -- { echoOn }",
	];
	assert.deepEqual(await client(["-nT", "--param_p=é", "-q", script.join(";\n")]), {
		out: `1\td1\n2\td2\n3\tx\n${script[3]}\n{"_cast('é', 'string')":"é"}\n`,
		error: "",
		code: 0,
	});
	assert.deepEqual(await client(["-q", "insert into t (a) format TSV"], "4\n5\n"), { out: "", error: "", code: 0 });
	assert.deepEqual(await client(["-q", "select nope"]), {
		out: "",
		error: `Received exception from server (version 3.0.33):\nCode: 47. DB::Exception: Received from localhost:${server.tcp}. DB::Exception: Missing columns: 'nope' while processing query: 'SELECT\n  nope', required columns: 'nope'. (UNKNOWN_IDENTIFIER)\n(query: select nope)\n`,
		code: 47,
	});
	assert.deepEqual(await client(["-q", "insert into t values"]), {
		out: "",
		error: "Code: 108. DB::Exception: No data to insert: (in query: insert into t values). (NO_DATA_TO_INSERT)\n\n",
		code: 108,
	});
	assert.deepEqual(
		await client(["--external", "--file=-", "--types=int", "-q", "select sum(_1), (select count() from t) from _data"], "7\n8\n"),
		{
			out: "15\t5\n",
			error: "",
			code: 0,
		},
	);
});

test("local queries need no server", async () => {
	const file = join(folder, "rows.csv");
	writeFileSync(file, '1,"x"\n2,"y"\n');
	const query = `select s.a, f.c2 from stream as s inner join file('${file}') as f on s.a = f.c1; select nope`;
	const { out, error, code } = await run(runLocal, ["-S", "a int, b string", "-q", query], "1\tz\n");
	assert.deepEqual({ out, code }, { out: "1\tx\n", code: 47 });
	assert.match(error, /^Code: 47\. DB::Exception: Missing columns/);
});
