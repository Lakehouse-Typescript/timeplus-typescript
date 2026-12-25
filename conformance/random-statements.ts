/**
 * Makes, fills, changes and drops tables with random statements, here and on a real Proton, and compares after each statement what the
 * servers say about them. At the end both servers start again, and all is compared once more.
 *
 * node conformance/random-statements.ts --program=/usr/local/bin/proton [--folder=/tmp/random-statements] [--port=27200] [--ours=…]
 *   [--sequences=50] [--seed=1] [--length=25] [--shrink] [--file=…]
 * With `--file` the statements come from a file: one per line, an empty line ends a sequence, and `{db}` is the name of the database.
 */
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { Random } from "./random-queries.ts";
import { DATABASE, StatementMaker, type Table, type TableColumn } from "./random-tables.ts";
import { type Answer, ServerProcess, sleep } from "./server-process.ts";

const { values: options } = parseArgs({
	options: {
		program: { type: "string" },
		ours: { type: "string" },
		folder: { type: "string", default: "/tmp/random-statements" },
		port: { type: "string", default: "27200" },
		sequences: { type: "string", default: "50" },
		seed: { type: "string", default: "1" },
		length: { type: "string", default: "25" },
		batch: { type: "string", default: "10" },
		most: { type: "string", default: "40" },
		shrink: { type: "boolean", default: false },
		file: { type: "string" },
		verbose: { type: "boolean", default: false },
	},
});
if (!options.program) throw new Error("--program says where the program of a real Proton is");

const port = Number(options.port);
const ours = new ServerProcess({ folder: join(options.folder!, "ours"), port, program: options.ours });
const real = new ServerProcess({ folder: join(options.folder!, "real"), port: port + 10, program: options.program });
const servers = [ours, real] as const;

/** Mutations and changes of columns are done when the statement ends. */
const settings = { mutations_sync: "2", max_threads: "1", wait_end_of_query: "1" };

const inDatabase = (sql: string, database: string): string => sql.replaceAll(DATABASE, database);

/** The text without what is another one each time. */
const plain = (text: string, database: string): string =>
	text
		.replaceAll(` (version 3.0.33)`, "")
		.replaceAll(database, DATABASE)
		.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[1-9a-f][0-9a-f]{3}-[0-9a-f]{4}-[0-9a-f]{12}/g, "<uuid>")
		.replace(/\/\S*\/(real\/data|ours\/data)\//g, "<data>/")
		.replace(/_tmp_alter\d+/g, "_tmp_alter")
		.replace(/_subquery\d+/g, "_subquery")
		// Which slot of the plan a value is in.
		.replace(/(?<=while executing 'FUNCTION .*) :{1,2} \d+(?=[),']|$)/g, "")
		.replace(/(?<=views depend on it: ).*(?=\. \()/, (names) => names.split(", ").sort().join(", "))
		.replace(/, 0x[0-9a-f]+\n/g, "")
		.trimEnd();

/** What a server says, by the name of the question. */
type View = Map<string, string>;

function hasTimed(answer: Answer): boolean {
	return answer.code === -1;
}

async function ask(server: ServerProcess, sql: string, database: string, others: Readonly<Record<string, string>> = {}): Promise<string> {
	const answer = await Promise.race([
		server.query(inDatabase(sql, database), { ...settings, database, ...others }),
		sleep(60_000).then((): Answer => ({ code: -3, text: "No answer after a minute" })),
	]);
	if (hasTimed(answer)) throw new ServerGone(server, sql);
	return plain(answer.text, database);
}

class ServerGone extends Error {
	readonly server: ServerProcess;

	constructor(server: ServerProcess, sql: string) {
		super(`${server === real ? "Proton" : "Our server"} is gone after ${sql}`);
		this.server = server;
	}
}

const quoted = (name: string): string => `\`${name}\``;

/** The tables of a database, from the real server. */
async function tablesOf(database: string): Promise<Table[]> {
	const lines = async (sql: string): Promise<string[][]> => {
		const text = await ask(real, sql, database);
		return text === "" ? [] : text.split("\n").map((line) => line.split("\t"));
	};
	const tables = await lines(
		"SELECT name, engine, partition_key, sorting_key, extract(engine_full, '^\\s*([^\\n]*)') FROM system.tables WHERE database = '{db}' ORDER BY name FORMAT TSVRaw",
	);
	const columns = await lines(
		"SELECT table, name, type, default_kind FROM system.columns WHERE database = '{db}' ORDER BY table, position FORMAT TSVRaw",
	);
	const indexes = await lines(
		"SELECT table, name FROM system.data_skipping_indices WHERE database = '{db}' ORDER BY table, name FORMAT TSVRaw",
	);
	return tables
		.filter(([name]) => !name!.startsWith("."))
		.map(([name, engine = "", partitionKey = "", sortingKey = "", engineArguments = ""]) => ({
			name: name!,
			engine,
			partitionKey,
			sortingKey,
			engineArguments,
			columns: columns
				.filter(([table]) => table === name)
				.map(([, column, type, kind = ""]): TableColumn => ({ name: column!, type: type!, kind })),
			indexes: indexes.filter(([table]) => table === name).map(([, index]) => index!),
		}));
}

/** Questions about the whole database. Proton shows streams and views with their old names there until the next start. */
const general: Readonly<Record<string, string>> = {
	tables:
		"SELECT name, engine, partition_key, sorting_key, primary_key, sampling_key, comment, " +
		"replace_regexp_one(create_table_query, '^([A-Z ]+) [^ \\n]+', '\\\\1') AS query, engine_full, as_select, total_rows, " +
		"length(dependencies_table) AS dependencies, storage_policy FROM system.tables WHERE database = '{db}' AND name NOT LIKE '.%' ORDER BY name FORMAT TSVWithNames",
	columns:
		"SELECT table, position, name, type, default_kind, default_expression, comment, is_in_partition_key, is_in_sorting_key, is_in_primary_key, " +
		"is_in_sampling_key, compression_codec, character_octet_length, numeric_precision, numeric_scale, datetime_precision " +
		"FROM system.columns WHERE database = '{db}' AND table NOT LIKE '.%' ORDER BY table, position FORMAT TSVWithNames",
	indexes:
		"SELECT table, name, type, expr, granularity FROM system.data_skipping_indices WHERE database = '{db}' ORDER BY table, name FORMAT TSVWithNames",
	// A merge that drops all rows leaves an empty part behind for a while.
	parts:
		"SELECT table, partition, partition_id, sum(rows) AS rows FROM system.parts WHERE active AND rows > 0 AND database = '{db}' AND table NOT LIKE '.%' " +
		"GROUP BY table, partition, partition_id ORDER BY table, partition, partition_id FORMAT TSVWithNames",
	// Those of streams get new columns with a merge, and nobody knows when that comes.
	"columns of parts":
		"SELECT table, column, type, default_kind, default_expression, sum(rows) AS rows FROM system.parts_columns WHERE active AND rows > 0 AND database = '{db}' " +
		"AND table IN (SELECT name FROM system.tables WHERE database = '{db}' AND engine != 'Stream') GROUP BY table, column, type, default_kind, default_expression ORDER BY table, column, type FORMAT TSVWithNames",
	mutations:
		"SELECT table, command, is_done, latest_fail_reason != '' AS failed FROM system.mutations WHERE database = '{db}' ORDER BY table, command, is_done FORMAT TSVWithNames",
	"detached parts":
		"SELECT table, partition_id, reason, count() AS n FROM system.detached_parts WHERE database = '{db}' " +
		"GROUP BY table, partition_id, reason ORDER BY table, partition_id, reason FORMAT TSVWithNames",
	dictionaries:
		"SELECT name, key.names, key.types, attribute.names, attribute.types FROM system.dictionaries WHERE database = '{db}' ORDER BY name FORMAT TSVWithNames",
	functions: "SELECT name, create_query FROM system.functions WHERE name LIKE '{db}%' ORDER BY name FORMAT TSVWithNames",
	policies: "SELECT * EXCEPT id FROM system.row_policies WHERE database = '{db}' ORDER BY name FORMAT TSVWithNames",
	grants:
		"SELECT * FROM system.grants WHERE user_name LIKE '{db}%' OR role_name LIKE '{db}%' ORDER BY user_name, role_name, access_type, table, column FORMAT TSVWithNames",
	"grants of the user": "SHOW GRANTS FOR {db}_u",
};

async function look(server: ServerProcess, database: string, tables: readonly Table[]): Promise<View> {
	const questions = Object.entries(general).map(([name, sql]) => [name, ask(server, sql, database)] as const);
	for (const { name, engine, columns } of tables) {
		const from = engine === "Stream" || engine === "MaterializedView" || engine === "View" ? `table(${quoted(name)})` : quoted(name);
		const others = columns.some((column) => column.name === "_tp_time") ? "* EXCEPT _tp_time" : "*";
		const rows = async (list: string): Promise<string> => {
			const text = await ask(server, `SELECT ${list} FROM ${from}`, database, { default_format: "TSVWithNamesAndTypes" });
			const [names, types, ...lines] = text.split("\n");
			return [names, types, ...lines.sort()].join("\n");
		};
		questions.push(
			[`SHOW CREATE ${name}`, ask(server, `SHOW CREATE ${quoted(name)}`, database, { default_format: "TSVRaw" })],
			[`DESCRIBE ${name}`, ask(server, `DESCRIBE ${quoted(name)}`, database)],
			[`rows of ${name}`, rows(others)],
		);
		const computed = columns.filter(({ kind }) => kind === "ALIAS" || kind === "MATERIALIZED").map((column) => quoted(column.name));
		if (computed.length > 0) questions.push([`computed columns of ${name}`, rows(computed.join(", "))]);
	}
	return new Map(await Promise.all(questions.map(async ([name, answer]) => [name, await answer] as const)));
}

/** The errors of the real server, by name. */
const errors = new Map<string, number>();

/** Answers that can still change when a statement has ended. */
const comesLate = /^(rows|computed|parts|columns of|mutations|tables|detached)/;

interface Difference {
	/** What was asked, and the kind of the statement before it. */
	readonly kind: string;
	readonly here: string;
	readonly there: string;
}

/** The first line that is not the same. */
function firstLine(here: string, there: string): readonly [string, string] {
	const [a, b] = [here.split("\n"), there.split("\n")];
	const cellsOf = (line: string | undefined): string[] => line?.split("\t") ?? [];
	for (let i = 0; i < Math.max(a.length, b.length); i++) {
		if (a[i] === b[i]) continue;
		const [left, right] = [cellsOf(a[i]), cellsOf(b[i])];
		if (left.length !== right.length || left.length < 3) return [a[i] ?? "(no line)", b[i] ?? "(no line)"];
		const names = cellsOf(a[0]);
		const cell = left.findIndex((text, k) => text !== right[k]);
		const place = `${left[0]} ${left[1]} ${names[cell] ?? ""}: `;
		return [place + left[cell], place + right[cell]];
	}
	return ["", ""];
}

/** The words of a statement that say what it does. */
const kindOf = (sql: string): string => {
	const words = sql
		.replace(/'(\\.|[^'\\])*'/g, "")
		.replace(/\{db\}\w*/g, "")
		.match(/\b[A-Z]{2,}\b/g);
	return (words ?? []).slice(0, 5).join(" ");
};

/** What a difference looks like without names and numbers. */
const patternOf = (text: string): string =>
	text
		.replace(/'(\\.|[^'\\])*'/g, "'…'")
		.replace(/\b[a-z]?\d+\b/g, "#")
		.slice(0, 200);

const signatureOf = ({ kind, here, there }: Difference): string => {
	const error = /Code: (\d+)/;
	const [left, right] = [error.exec(here)?.[1], error.exec(there)?.[1]];
	if (left !== right) return `${kind.split(" | ")[1]}: ${left ?? "no error"} here, ${right ?? "no error"} there: ${patternOf(there)}`;
	return `${kind.replace(/ (of )?t\d+| v\d+| d\d+/, "")}: ${patternOf(there)}`;
};

class Run {
	readonly database: string;
	readonly done: string[] = [];
	readonly differences: Difference[] = [];
	readonly #known = new Set<string>();

	constructor(database: string) {
		this.database = database;
	}

	async start(): Promise<void> {
		for (const server of servers) {
			const answer = await ask(server, "CREATE DATABASE {db}", this.database, { database: "default" });
			if (answer !== "") throw new Error(answer);
		}
	}

	async drop(): Promise<void> {
		for (const server of servers) {
			for (const sql of ["DROP DATABASE {db} CASCADE", "DROP USER IF EXISTS {db}_u", "DROP ROLE IF EXISTS {db}_r"]) {
				await ask(server, sql, this.database, { database: "default", force_drop_big_stream: "1" });
			}
		}
	}

	/** Runs a statement and gives what is not the same afterwards and was the same before. */
	async step(sql: string): Promise<Difference[]> {
		this.done.push(sql);
		const answers: string[] = [];
		for (const server of servers) answers.push(await ask(server, sql, this.database));
		const found: Difference[] = [];
		const [here, there] = answers as [string, string];
		const error = /Code: \d+\..*?\(([A-Z_]+)\)$/s.exec(there)?.[1];
		if (error) errors.set(error, (errors.get(error) ?? 0) + 1);
		if (options.verbose) console.log(`${sql}\n${there.replace(/^(?=.)/gm, "      ")}`);
		if (here !== there) found.push({ kind: `answer | ${kindOf(sql)}`, here, there });
		// After an error of one side the tables are different ones, which says nothing more.
		found.push(...(await this.compare(kindOf(sql))));
		this.differences.push(...found);
		return found;
	}

	/** Compares what the servers say. Rows of streams need a while until they are in the tables. */
	async compare(after: string): Promise<Difference[]> {
		const tables = await tablesOf(this.database);
		let found: Difference[] = [];
		const begin = performance.now();
		do {
			if (found.length > 0) await sleep(200);
			const [here, there] = await Promise.all([look(ours, this.database, tables), look(real, this.database, tables)]);
			found = [];
			for (const [name, text] of there) {
				const other = here.get(name)!;
				if (other === text || this.#known.has(name)) continue;
				const [left, right] = firstLine(other, text);
				found.push({ kind: `${name} | ${after}`, here: left, there: right });
			}
		} while (found.some(({ kind }) => comesLate.test(kind)) && performance.now() - begin < 4000);
		for (const { kind } of found) this.#known.add(kind.split(" | ")[0]!);
		return found;
	}
}

/** Runs some statements in a database of their own, and says whether a difference with this signature comes up. */
async function comesUp(statements: readonly string[], signature: string, database: string): Promise<boolean> {
	const run = new Run(database);
	await run.start();
	try {
		for (const sql of statements) if ((await run.step(sql)).some((difference) => signatureOf(difference) === signature)) return true;
		return false;
	} finally {
		await run.drop();
	}
}

let databases = 0;
const nextDatabase = (): string => `r${options.seed}_${++databases}`;

async function shorter(statements: readonly string[], signature: string): Promise<readonly string[]> {
	let left = statements;
	for (let i = left.length - 2; i >= 0; i--) {
		const fewer = left.toSpliced(i, 1);
		if (await comesUp(fewer, signature, nextDatabase())) left = fewer;
	}
	return left;
}

const seen = new Map<string, number>();
let statements = 0;
let sequences = 0;
let sameSequences = 0;

async function report(run: Run, found: readonly Difference[]): Promise<void> {
	for (const difference of found) {
		const signature = signatureOf(difference);
		const times = seen.get(signature) ?? 0;
		seen.set(signature, times + 1);
		if (times > 0 || seen.size > Number(options.most)) continue;
		let list: readonly string[] = run.done;
		if (options.shrink && !difference.kind.endsWith("restart") && (await comesUp(list, signature, nextDatabase())))
			list = await shorter(list, signature);
		console.log(
			`\n-- ${difference.kind}\n${list.join("\n")}\n   here:   ${difference.here.slice(0, 600)}\n   Proton: ${difference.there.slice(0, 600)}`,
		);
	}
}

/** Sequences of statements: from a file, or random ones that are made as they run. */
function* sources(): Generator<(run: Run) => AsyncGenerator<string>> {
	if (options.file) {
		for (const text of readFileSync(options.file, "utf8")
			.trim()
			.split(/\n\s*\n/)) {
			yield async function* () {
				yield* text.split("\n").filter((line) => line !== "" && !line.startsWith("--"));
			};
		}
		return;
	}
	for (let i = 0; i < Number(options.sequences); i++) {
		const random = new Random(Number(options.seed) * 1000 + i);
		yield async function* (run) {
			const maker = new StatementMaker(random);
			const length = Math.ceil(Number(options.length) / 2) + random.below(Number(options.length));
			for (let k = 0; k < length; k++) {
				maker.tables = await tablesOf(run.database);
				yield maker.make();
			}
		};
	}
}

/** Starts both servers again and compares the databases once more. */
async function restart(runs: readonly Run[]): Promise<void> {
	for (const server of servers) await server.stop();
	for (const server of servers) await server.start();
	for (const run of runs) {
		const found = await run.compare("restart");
		run.differences.push(...found);
		await report(run, found);
		if (run.differences.length === 0) sameSequences++;
		await run.drop();
	}
}

process.on("exit", () => {
	for (const { isRunning, pid } of servers) if (isRunning) process.kill(pid!, "SIGKILL");
});
process.on("SIGTERM", () => process.exit(1));

/** Starts both servers without any databases. A server that a table brought down would not come up with it. */
async function startEmpty(): Promise<void> {
	for (const server of servers) if (server.isRunning) await server.stop();
	rmSync(options.folder!, { recursive: true, force: true });
	for (const server of servers) await server.start();
}

await startEmpty();
let open: Run[] = [];
for (const source of sources()) {
	const run = new Run(nextDatabase());
	sequences++;
	try {
		await run.start();
		for await (const sql of source(run)) {
			statements++;
			const found = await run.step(sql);
			if (found.length > 0) await report(run, found);
		}
		open.push(run);
	} catch (error) {
		if (!(error instanceof ServerGone)) throw error;
		console.log(`\n-- ${error.message}\n${run.done.join("\n")}`);
		await startEmpty();
		open = [];
	}
	if (open.length >= Number(options.batch)) {
		await restart(open);
		open = [];
	}
}
await restart(open);
for (const server of servers) await server.stop();
console.log(
	`\n${sequences} sequences with ${statements} statements, ${sameSequences} of them the same all the way; ${seen.size} kinds of differences:`,
);
console.log(`errors of Proton: ${[...errors].map(([name, times]) => `${name} ${times}`).join(", ")}`);
for (const [signature, times] of [...seen].sort((a, b) => b[1] - a[1]))
	console.log(`${String(times).padStart(4)}  ${signature.replaceAll("\n", " ")}`);
