/**
 * Runs Proton's smoke tests of queries over streams with this engine and with a real server at the same time, and shows where the rows
 * differ: `node conformance/smoke-tests.ts [--only=<regex>] [--part=n/m] [--workers=60] [--show] [--cache=<folder>] [--own]`.
 *
 * `--only` is matched against `<file>#<id> <name> [<tags>]`. `--workers` tests run side by side, as they mostly wait. With `--cache` the
 * results of the real server are kept and used again. `--own` runs only this engine and checks against the rows that the test expects.
 * Needs `python3` with `yaml` to read the tests.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { LocalEngine } from "../src/engine.ts";
import { type LiveQuery, OwnServer, RealServer, type StreamingServer } from "./streaming-servers.ts";

const folder = process.env.PROTON_SMOKE_TESTS ?? "/home/user/timeplus-io/proton-3.0.33/tests/stream/test_stream_smoke";

/** What comes before and after a statement or some rows. Numbers are seconds. */
interface Conditions {
	readonly wait?: number | string;
	readonly sleep?: number | string;
	readonly depends_on?: string | number;
	readonly depends_on_stream?: string;
	readonly depends_on_done?: string | number;
	/** Queries to end afterwards. */
	readonly kill?: string | number;
	readonly kill_wait?: number | string;
	readonly drop_view?: string;
	readonly drop_view_wait?: number | string;
	readonly drop_stream?: string;
	readonly drop_stream_wait?: number | string;
}

interface Statement extends Conditions {
	readonly client?: "python" | "rest" | "exec";
	readonly query_type?: "table" | "stream";
	readonly query_id?: string | number;
	readonly query?: string;
	readonly run_mode?: string;
	readonly query_end_timer?: number | string;
	readonly query_url?: string;
	readonly data?: UserFunction;
	readonly user?: string;
}

interface UserFunction {
	readonly type: string;
	readonly name: string;
	readonly arguments: readonly { readonly name: string; readonly type: string }[];
	readonly return_type: string;
	readonly is_aggregation?: boolean;
	readonly source: string;
}

interface Input extends Conditions {
	readonly table_name: string;
	readonly columns?: readonly string[];
	readonly data: readonly (readonly unknown[])[];
}

interface Step {
	readonly statements?: readonly Statement[];
	readonly inputs?: readonly Input[];
}

interface TableSchema {
	readonly name: string;
	readonly columns: readonly { readonly name: string; readonly type: string; readonly default?: string }[];
	readonly event_time_column?: string;
}

type Expected = string | Record<string, unknown> | readonly (readonly unknown[])[];

interface SmokeTest {
	readonly key: string;
	readonly steps: readonly Step[];
	readonly schemas: readonly TableSchema[];
	readonly setup: readonly Step[];
	readonly expected: readonly { readonly query_id: string | number; readonly expected_results: Expected }[];
}

/**
 * Space in GB that has to be free on the disk of the real server. It refuses rows for streams when less than a tenth of the disk is free, and
 * with the usual configuration a stream takes 24 MB until several minutes after its end.
 */
const freeSpace = Number(process.env.PROTON_FREE_SPACE ?? 32);

const sleep = (seconds: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, seconds * 1000));
const listOf = (names: string | number | undefined): string[] =>
	names === undefined ? [] : `${names}`.split(",").map((name) => name.trim());

function readTests(): SmokeTest[] {
	const files = readdirSync(folder)
		.filter((name) => /\.(json|yaml)$/.test(name))
		.sort();
	const script = "import json,sys,yaml\nprint(json.dumps([yaml.load(open(f), yaml.CSafeLoader) for f in sys.argv[1:]], default=str))";
	const text = execFileSync("python3", ["-c", script, ...files.map((name) => join(folder, name))], {
		maxBuffer: 1 << 28,
		encoding: "utf8",
	});
	const suites = JSON.parse(text);
	return files.flatMap((file, i) => {
		const { tests, test_suite_config: config } = suites[i];
		const skipped = new Set<string>(config.tests_2_run?.tags_2_skip?.default ?? []);
		const setup = config.setup ? [config.setup as Step] : [];
		return tests
			.filter(({ tags }: { tags?: string[] }) => !tags?.some((tag) => skipped.has(tag)))
			.map((test: Record<string, never>) => ({
				key: `${file.replace(/\.\w+$/, "")}#${test.id} ${test.name} [${test.tags}]`,
				steps: test.steps,
				schemas: config.table_schemas ?? [],
				setup,
				expected: test.expected_results,
			}));
	});
}

/** Why a test cannot run in a process alone, if so. */
function reasonToSkip({ steps }: SmokeTest): string | undefined {
	for (const { client, query_url, user, query = "" } of steps.flatMap(({ statements = [] }) => statements)) {
		if (client === "exec") return "needs a shell";
		if (client === "rest" && !query_url?.endsWith("/udfs")) return "needs HTTP";
		if (user || /\bcreate\s+(user|role|row)\b/i.test(query)) return "needs users";
		if (/\bdefault\./.test(query)) return "needs its own server";
	}
	return undefined;
}

/** Reads billions of numbers. This engine has one thread, so other queries would get their rows late and show fewer steps on the way. */
const isHeavy = ({ steps }: SmokeTest): boolean => /\bnumbers\(\d{10,}\)/.test(JSON.stringify(steps));

/** Functions of users belong to no database, so they get names of their own. */
function functionNames({ steps }: SmokeTest): string[] {
	const names = new Set<string>();
	for (const { data, query = "" } of steps.flatMap(({ statements = [] }) => statements)) {
		if (data?.source) names.add(data.name);
		const created = /\bcreate\s+(?:or\s+replace\s+)?(?:remote\s+|aggregate\s+)*function\s+(?:if\s+not\s+exists\s+)?(\w+)/i.exec(query);
		if (created) names.add(created[1]!);
	}
	return [...names];
}

function createFunction({ name, arguments: args, return_type, is_aggregation, source }: UserFunction): string {
	const list = args.map((each) => `${each.name} ${each.type}`).join(", ");
	return `create ${is_aggregation ? "aggregate " : ""}function ${name}(${list}) returns ${return_type} language javascript as $$${source}$$`;
}

function createStream({ name, columns, event_time_column: time }: TableSchema): string {
	const list = columns.map((column) => `\`${column.name}\` ${column.type}${column.default ? ` default ${column.default}` : ""}`);
	return `create stream if not exists ${name} (${list.join(", ")})${time ? ` settings event_time_column = '${time.replaceAll("'", "\\'")}'` : ""}`;
}

/** Under this name are the messages of errors. */
const FAILED = "failed";

/** The rows by the ids of queries. */
type Results = Record<string, string[]>;

/** Python takes its time too. Without that, rows and the timers of queries would meet at the same moment. */
const pause = (seconds: number): Promise<void> => sleep(seconds < 1 ? seconds : seconds + 0.15);

/** Runs the steps of a test on a server, with the same pauses as Proton's own runner. */
class TestRun {
	readonly #test: SmokeTest;
	readonly #server: StreamingServer;
	readonly #database: string;
	readonly #functions: readonly string[];
	readonly #ids: ReadonlySet<string>;
	readonly #live: { readonly statement: Statement; readonly id: string; readonly query: LiveQuery }[] = [];
	readonly #starting: Promise<void>[] = [];
	readonly #results: Results = {};
	readonly #done = new Set<string>();

	constructor(test: SmokeTest, server: StreamingServer, database: string) {
		this.#test = test;
		this.#server = server;
		this.#database = database;
		this.#functions = functionNames(test);
		this.#ids = new Set(test.steps.flatMap(({ statements = [] }) => statements).map(({ query_id: id }) => `${id}`));
	}

	#ownId(id: string): string {
		return `${this.#database}_${id}`;
	}

	/** Names that are the same for the whole server are replaced. */
	#rewrite(sql: string): string {
		let text = sql.trim().replace(/;$/, "");
		for (const name of this.#functions) text = text.replace(new RegExp(`\\b${name}\\b`, "g"), `${this.#database}_${name}`);
		return text.replace(/(\bquery_id\s*=\s*|\b(?:from|to|query)\s+)'([^']+)'/gi, (all, before: string, id: string) =>
			this.#ids.has(id) ? `${before}'${this.#ownId(id)}'` : all,
		);
	}

	async #until(isTrue: () => Promise<boolean>, seconds = 15): Promise<void> {
		for (const end = Date.now() + seconds * 1000; Date.now() < end; ) {
			if (await isTrue()) return;
			await sleep(0.1);
		}
	}

	async #before({ depends_on, depends_on_stream, depends_on_done, wait, sleep: rest }: Conditions, ignoresWait = false): Promise<void> {
		const streams = listOf(depends_on_stream);
		if (streams.length > 0) {
			const names = streams.map((name) => `'${name}'`);
			const sql = `select count() from system.tables where database = '${this.#database}' and name in (${names})`;
			await this.#until(async () => Number(await this.#server.run(sql)) >= streams.length, 5);
		}
		for (const id of listOf(depends_on)) {
			// A query that has ended may be recovered later.
			const isOver = (): boolean => this.#done.has(id) && this.#live.length === this.#starting.length;
			await this.#until(async () => isOver() || (await this.#server.isRunning(this.#ownId(id))));
			await pause(1);
		}
		for (const id of listOf(depends_on_done)) await this.#until(async () => this.#done.has(id));
		if (!ignoresWait) await pause(Number(wait ?? 0) + Number(rest ?? 0));
	}

	async #after(conditions: Conditions): Promise<void> {
		if (conditions.kill !== undefined) {
			await sleep(Number(conditions.kill_wait ?? 0));
			for (const id of listOf(conditions.kill)) await this.#kill(id);
		}
		for (const kind of ["view", "stream"] as const) {
			const names = listOf(conditions[`drop_${kind}`]);
			if (names.length > 0) await sleep(Number(conditions[`drop_${kind}_wait`] ?? 0));
			for (const name of names) await this.#server.run(`drop ${kind} if exists ${name}`);
		}
	}

	async #kill(id: string): Promise<void> {
		await this.#server.run(`kill query where query_id = '${this.#ownId(id)}' sync`);
	}

	async #start(statement: Statement, sql: string): Promise<void> {
		await this.#before(statement);
		const id = `${statement.query_id ?? `unnamed${this.#live.length}`}`;
		const query = this.#server.start(sql, this.#ownId(id));
		this.#live.push({ statement, id, query });
		await query.ended;
		this.#results[id] = query.lines;
		this.#done.add(id);
		await this.#after(statement);
	}

	async #statement(statement: Statement, isPreparation: boolean): Promise<void> {
		const { data, query = "", query_type: type, run_mode: mode, query_id: id } = statement;
		const sql = this.#rewrite(statement.client === "rest" && data ? createFunction(data) : query);
		if (type === "stream" || mode === "process") {
			this.#starting.push(this.#start(statement, sql));
			return;
		}
		await this.#before(statement, isPreparation);
		const answer = this.#server.run(sql, id === undefined ? undefined : this.#ownId(`${id}_${this.#done.size}`));
		const text = await Promise.race([answer, sleep(20).then(() => "no end")]);
		if (id !== undefined) {
			this.#results[`${id}`] = text ? text.split("\n") : [];
			this.#done.add(`${id}`);
		}
		await this.#after(statement);
	}

	async #step({ statements = [], inputs = [] }: Step, startedWaits: number): Promise<number> {
		let isPreparation = true;
		let waits = 0;
		for (const statement of statements) {
			isPreparation &&= statement.client === "rest" || /^\s*(drop|create stream|create random stream)\b/i.test(statement.query ?? "");
			if (statement.query_type === "stream") waits = Math.max(waits, Number(statement.wait ?? 0));
			await this.#statement(statement, isPreparation);
		}
		if (inputs.length > 0) await sleep(startedWaits + 1);
		for (const input of inputs) {
			await this.#before(input);
			const columns = input.columns ?? this.#test.schemas.find(({ name }) => name === input.table_name)?.columns.map(({ name }) => name);
			const rows = input.data.map((row) => JSON.stringify(row)).join("\n");
			const list = columns ? `(${columns.map((name) => `\`${name}\``).join(", ")})` : "";
			await this.#server.run(`insert into ${input.table_name} ${list} format JSONCompactEachRow\n${rows}`);
			await this.#after(input);
		}
		if (inputs.length > 0) await sleep(1);
		return waits;
	}

	async run(): Promise<Results> {
		for (const schema of this.#test.schemas) await this.#server.run(createStream(schema));
		for (const step of this.#test.setup) await this.#step(step, 0);
		let waits = 0;
		for (const step of this.#test.steps) waits = await this.#step(step, waits);
		await this.#until(async () => this.#live.length === this.#starting.length, waits + 2);
		await sleep(waits > 0 ? 0.5 : 0.1);
		for (let i = 0; i < this.#live.length; i++) {
			const { statement, id, query } = this.#live[i]!;
			if (this.#done.has(id)) continue;
			await Promise.race([query.ended, sleep(Number(statement.wait ?? 0) + Number(statement.query_end_timer ?? 0))]);
			if (!this.#done.has(id)) await this.#kill(id);
			await Promise.race([query.ended, sleep(1)]);
			await query.stop();
		}
		await Promise.race([Promise.all(this.#starting), sleep(2)]);
		for (const { id, query } of this.#live) this.#results[id] ??= query.lines;
		for (const name of this.#functions) await this.#server.run(`drop function if exists ${this.#database}_${name}`);
		this.#results[FAILED] = this.#server.failures.filter((line) => !line.startsWith("Code: 394."));
		// The end of a query that was stopped is no error.
		for (const [id, lines] of Object.entries(this.#results)) this.#results[id] = lines.filter((line) => line !== "error_code:394");
		return this.#results;
	}
}

/** A value of a row, or of an expected row as Python shows it, in a form where equal values are equal texts. */
function plainValue(value: unknown): string {
	if (value === null || value === undefined) return "null";
	return (typeof value === "string" ? value : JSON.stringify(value))
		.replace(/^(None|\\N)$/, "null")
		.replace(/\b(True|False)\b/g, (word) => word.toLowerCase())
		.replaceAll("(", "[")
		.replaceAll(")", "]")
		.replaceAll(",]", "]")
		.replaceAll("NULL", "null")
		.replaceAll("None", "null")
		.replace(/(:\d\d)\.0+\b/g, "$1")
		.replace(/\+00:00/g, "")
		.replace(/[\s'"\\]/g, "");
}

function sameValue(expected: unknown, actual: string): boolean {
	const a = plainValue(expected);
	const b = plainValue(actual);
	if (a === b || a === "any_value") return true;
	const [x, y] = [Number(a === "true" ? 1 : a === "false" ? 0 : a), Number(b === "true" ? 1 : b === "false" ? 0 : b)];
	if (a !== "" && b !== "" && Math.abs(x - y) <= 0.01 * Math.max(Math.abs(x), Math.abs(y))) return true;
	const [parts, others] = [a.split(","), b.split(",")];
	return parts.length === others.length && parts.every((part, i) => part === "any_value" || part === others[i]);
}

/** As in Proton's runner, the order of rows does not matter. */
function fulfils(expected: Expected, lines: readonly string[]): boolean {
	if (typeof expected === "string") return expected === "skip" || expected === lines[lines.length - 1];
	if (!Array.isArray(expected)) return true;
	const rows = lines.map((line) => line.split("\t"));
	if (expected.length !== rows.length) return false;
	return expected.every((row: readonly unknown[]) => rows.some((other) => row.every((value, i) => sameValue(value, other[i] ?? ""))));
}

type Verdict = "same" | "order" | "expected" | "different";

function compare(test: SmokeTest, own: Results, real: Results | undefined): Verdict {
	let verdict: Verdict = "same";
	for (const { query_id: id, expected_results: expected } of test.expected) {
		const ours = own[id] ?? ["no result"];
		if (!real) {
			if (!fulfils(expected, ours)) return "different";
			continue;
		}
		const theirs = real[id] ?? ["no result"];
		if (ours.join("\n") === theirs.join("\n")) continue;
		if ([...ours].sort().join("\n") === [...theirs].sort().join("\n")) {
			if (verdict === "same") verdict = "order";
		} else if (fulfils(expected, ours)) verdict = "expected";
		else return "different";
	}
	return verdict;
}

function show(test: SmokeTest, own: Results, real: Results | undefined): void {
	const indented = (lines: readonly string[]): string => lines.map((line) => `      ${line}`).join("\n");
	const plain = (line: string): string => line.replaceAll(/s2_smoke_\d+_\d+/g, "…").replace(/ \(version .*?\)/, "");
	const failed = [own, real ?? {}].map((results) => (results[FAILED] ?? []).map(plain));
	if (failed[0]!.join() !== failed[1]!.join()) {
		if (failed[0]!.length > 0) console.log(`  failed in own:\n${indented(failed[0]!)}`);
		if (failed[1]!.length > 0) console.log(`  failed in real:\n${indented(failed[1]!)}`);
	}
	for (const { query_id: id, expected_results: expected } of test.expected) {
		const ours = own[id] ?? ["no result"];
		const theirs = real?.[id] ?? (real ? ["no result"] : []);
		if (real && ours.join("\n") === theirs.join("\n")) continue;
		const statement = test.steps.flatMap(({ statements = [] }) => statements).find((each) => `${each.query_id}` === `${id}`);
		console.log(`  ${id}: ${statement?.query?.trim()}`);
		console.log(`    own${fulfils(expected, ours) ? " (as expected)" : ""}:\n${indented(ours)}`);
		if (real) console.log(`    real${fulfils(expected, theirs) ? " (as expected)" : ""}:\n${indented(theirs)}`);
		else
			console.log(
				`    expected:\n${indented(Array.isArray(expected) ? expected.map((row) => row.join("\t")) : [JSON.stringify(expected)])}`,
			);
	}
}

const option = (name: string): string | undefined => process.argv.find((arg) => arg.startsWith(`--${name}=`))?.slice(name.length + 3);
const has = (name: string): boolean => process.argv.includes(`--${name}`);

async function main(): Promise<void> {
	const only = new RegExp(option("only") ?? "", "i");
	const [part, parts] = (option("part") ?? "1/1").split("/").map(Number) as [number, number];
	const cache = option("cache");
	if (cache) mkdirSync(cache, { recursive: true });
	const chosen = readTests().filter(({ key }) => only.test(key));
	const tests = chosen.filter((test, i) => i % parts === part - 1 && !reasonToSkip(test));
	const admin = new RealServer("default");
	const engine = new LocalEngine();
	await engine.start();
	const counts: Record<Verdict, string[]> = { same: [], order: [], expected: [], different: [] };

	const waitForSpace = async (): Promise<void> => {
		while (Number(await admin.run("select min(free_space) from system.disks")) < freeSpace * 1e9) await sleep(2);
	};
	const runReal = async (test: SmokeTest, database: string): Promise<Results> => {
		const path = cache && join(cache, `${createHash("sha1").update(JSON.stringify(test)).digest("hex")}.json`);
		if (path && existsSync(path)) return JSON.parse(readFileSync(path, "utf8"));
		await waitForSpace();
		await admin.run(`create database ${database}`);
		try {
			const results = await new TestRun(test, new RealServer(database), database).run();
			const isDiskFull = results[FAILED]?.some((line) => line.startsWith("Code: 2529."));
			if (path && !isDiskFull) writeFileSync(path, JSON.stringify(results));
			return results;
		} finally {
			await admin.run(`drop database if exists ${database} cascade`);
		}
	};
	const runOwn = async (test: SmokeTest, database: string): Promise<Results> => {
		const server = await OwnServer.create(database, engine);
		const results = await new TestRun(test, server, database).run();
		await server.run(`drop database ${database} cascade`);
		return results;
	};

	const light = tests.filter((test) => !isHeavy(test));
	const ordered = [...light, ...tests.filter(isHeavy)];
	let next = 0;
	const work = async (end: number): Promise<void> => {
		while (next < end) {
			const index = next++;
			const test = ordered[index]!;
			const database = `s2_smoke_${process.pid}_${index}`;
			const [own, real] = await Promise.all([runOwn(test, database), has("own") ? undefined : runReal(test, database)]);
			const verdict = compare(test, own, real);
			counts[verdict].push(test.key);
			if (verdict !== "different" && !has("show")) continue;
			console.log(`${verdict}: ${test.key}`);
			show(test, own, real);
		}
	};
	const workers = Number(option("workers") ?? 60);
	await Promise.all(
		Array.from({ length: Math.min(workers, light.length) }, async (_, i) => {
			await sleep(i * 0.05);
			await work(light.length);
		}),
	);
	await work(ordered.length);
	console.log(`different: ${counts.different.sort().join("\n           ")}`);
	const numbers = Object.entries(counts).map(([verdict, keys]) => `${keys.length} ${verdict}`);
	console.log(
		`${numbers.join(", ")}; ${chosen.length - chosen.filter((test) => !reasonToSkip(test)).length} of ${chosen.length} cannot run here`,
	);
}

process.on("uncaughtException", (error) => console.log("uncaught", error));
await main();
process.exit(0);
