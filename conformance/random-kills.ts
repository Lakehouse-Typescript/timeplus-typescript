/**
 * Kills a server with SIGKILL while it runs random statements, starts it again and looks whether everything is as it should be. A second
 * server runs the same statements without being killed and says what should be there:
 *
 * - every statement that was answered holds, and one that was not is done completely or not at all,
 * - all rows are there, once; only materialized views may have rows twice that came after their last checkpoint,
 * - no files are left that belong to nothing,
 * - the statements after that work as usual.
 *
 * `crash-hooks.ts` counts the changes that a statement makes to files, on the second server, and one of them, or what goes on for a while
 * after the answer, is the last thing that the first server is about to do.
 *
 * node conformance/random-kills.ts [--folder=/tmp/random-kills] [--port=27220] [--sequences=20] [--seed=1] [--length=25] [--kills=3]
 *   [--file=…]
 * One of `--kills` statements is one that the server does not survive. With `--file` the statements come from a file: one per line, an
 * empty line ends a sequence, `{db}` is the name of the database, and behind `-- kill 5` or `-- kill 5 torn` the next statement ends
 * before its fifth change; `-- kill 0` kills right after the answer. `-- kill all` tries each change in a new database.
 */
import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { ask, firstLine, kindOf, look, ServerGone, tablesOf, type View } from "./database-view.ts";
import { Random } from "./random-queries.ts";
import { StatementMaker, type Table } from "./random-tables.ts";
import { ServerProcess, sleep } from "./server-process.ts";

const { values: options } = parseArgs({
	options: {
		folder: { type: "string", default: "/tmp/random-kills" },
		port: { type: "string", default: "27220" },
		sequences: { type: "string", default: "20" },
		seed: { type: "string", default: "1" },
		length: { type: "string", default: "25" },
		kills: { type: "string", default: "3" },
		file: { type: "string" },
	},
});

/** A server whose changes of files are counted. */
class CountedServer extends ServerProcess {
	readonly #control: string;

	constructor(name: string, port: number) {
		const folder = join(options.folder!, name);
		super({
			folder,
			port,
			nodeOptions: [`--import=${join(import.meta.dirname, "crash-hooks.ts")}`],
			environment: { CRASH_FOLDER: join(folder, "data"), CRASH_PORT: String(port + 6) },
		});
		this.#control = `http://127.0.0.1:${port + 6}`;
	}

	/** The number of changes until now. */
	async changes(): Promise<number> {
		return Number(await (await fetch(`${this.#control}/count`)).text());
	}

	async killBefore(change: number, isTorn: boolean): Promise<void> {
		await fetch(`${this.#control}/kill?in=${change}${isTorn ? "&torn=1" : ""}`);
	}

	/** What the process was about to do when it was killed. */
	get lastMoment(): string {
		const file = join(this.folder, "killed-at.txt");
		return existsSync(file) ? readFileSync(file, "utf8") : "";
	}

	forgetLastMoment(): void {
		rmSync(join(this.folder, "killed-at.txt"), { force: true });
	}
}

const port = Number(options.port);
const killed = new CountedServer("killed", port);
const other = new CountedServer("other", port + 10);

/** Materialized views and the tables they write into have rows twice after a kill. */
const isView = ({ engine, isFilled }: Table): boolean => engine === "MaterializedView" || isFilled;

/** Tables that lose their rows with every end, or do not say when they have which. */
const isMade = (sql: string): boolean => !/ENGINE = (Memory|Buffer)/.test(sql);

/** The view of a server without what can differ: how often rows are in materialized views. */
function comparable(view: View, tables: readonly Table[]): View {
	const views = new Set(tables.filter(isView).map(({ name }) => name));
	const result = new Map(view);
	const withoutViews = (name: string): void => {
		const lines = result.get(name)!.split("\n");
		result.set(name, lines.filter((line) => !views.has(line.split("\t")[0]!)).join("\n"));
	};
	for (const name of ["parts", "columns of parts"]) withoutViews(name);
	const [head = "", ...lines] = result.get("tables")!.split("\n");
	const place = head.split("\t").indexOf("total_rows");
	const masked = lines.map((line) => {
		const cells = line.split("\t");
		if (views.has(cells[0]!)) cells[place] = "";
		return cells.join("\t");
	});
	result.set("tables", [head, ...masked].join("\n"));
	for (const name of views) {
		for (const kind of ["rows of", "computed columns of"]) {
			const rows = result.get(`${kind} ${name}`);
			if (rows !== undefined) result.set(`${kind} ${name}`, [...new Set(rows.split("\n"))].join("\n"));
		}
	}
	return result;
}

/** Says what is not the same. */
function differences(here: View, there: View): string[] {
	const found: string[] = [];
	for (const [name, text] of there) {
		const mine = here.get(name) ?? "(nothing)";
		if (mine === text) continue;
		const [left, right] = firstLine(mine, text);
		found.push(`${name}\n      is:        ${left.slice(0, 500)}\n      should be: ${right.slice(0, 500)}`);
	}
	return found;
}

/** Rows of a materialized view that the killed server has less often than the other one. */
function lostRows(here: View, there: View, tables: readonly Table[]): string[] {
	return tables.filter(isView).flatMap(({ name }) => {
		const count = (view: View): Map<string, number> => {
			const counts = new Map<string, number>();
			for (const row of view.get(`rows of ${name}`)?.split("\n") ?? []) counts.set(row, (counts.get(row) ?? 0) + 1);
			return counts;
		};
		const mine = count(here);
		const lost = [...count(there)].filter(([row, times]) => (mine.get(row) ?? 0) < times);
		return lost.length > 0 ? [`rows of ${name}: ${lost.length} are lost, as ${lost[0]![0]}`] : [];
	});
}

/** An INSERT into a table with partitions writes one part after the other, and has no answer as long as some are missing. */
function isPart(sql: string, before: View, now: View, after: View): boolean {
	const [, name] = /^INSERT INTO (\w+)/.exec(sql) ?? [];
	const rowsOf = (view: View): string[] => view.get(`rows of ${name}`)?.split("\n") ?? [];
	const isWithin = (fewer: readonly string[], more: readonly string[]): boolean => {
		const left = [...more];
		return fewer.every((row) => {
			const i = left.indexOf(row);
			if (i >= 0) left.splice(i, 1);
			return i >= 0;
		});
	};
	const others = (view: View): string => {
		const isOther = ([key]: [string, string]): boolean => !/^(tables|parts|columns of parts)$/.test(key) && !key.endsWith(` of ${name}`);
		return JSON.stringify([...view].filter(isOther));
	};
	return (
		name !== undefined &&
		others(now) === others(after) &&
		isWithin(rowsOf(before), rowsOf(now)) &&
		isWithin(rowsOf(now), rowsOf(after)) &&
		new RegExp(`^${name}\t\\w*MergeTree`, "m").test(after.get("tables")!)
	);
}

/** Milliseconds until rows of the log are in the parts for sure. */
const FLUSH = 2200;

/** Looks until the rows of streams are in the tables and nothing changes any more. */
async function settled(server: ServerProcess, database: string): Promise<{ view: View; tables: Table[] }> {
	const tables = await tablesOf(server, database);
	if (tables.some(({ engine }) => /Stream|MaterializedView/.test(engine))) await sleep(FLUSH);
	let view = await look(server, database, tables);
	for (let i = 0; i < 20; i++) {
		await sleep(200);
		const next = await look(server, database, tables);
		const isSame = [...view].every(([name, text]) => next.get(name) === text);
		view = next;
		const cells = view
			.get("mutations")!
			.split("\n")
			.map((line) => line.split("\t"));
		// One that failed is tried again and again.
		if (isSame && !cells.some(([, , isDone, hasFailed]) => isDone === "0" && /^(0|false)$/.test(hasFailed ?? ""))) break;
	}
	return { view, tables };
}

/** Folders and files of tables that no table has, and files that nobody has finished. */
async function leftovers(server: ServerProcess): Promise<string[]> {
	const known = await server.run(
		"SELECT to_string(uuid) FROM system.tables WHERE uuid != to_uuid('00000000-0000-0000-0000-000000000000') UNION ALL SELECT to_string(uuid) FROM system.databases FORMAT TSV",
	);
	const uuids = new Set(known.split("\n"));
	const found: string[] = [];
	const uuid = /[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/;
	const walk = (folder: string, depth: number): void => {
		for (const entry of readdirSync(join(server.data, folder), { withFileTypes: true })) {
			const path = join(folder, entry.name);
			const [id] = uuid.exec(entry.name) ?? [];
			if ((id && !uuids.has(id)) || /\.tmp$|^tmp_|\.sql\.new$/.test(entry.name)) found.push(path);
			else if (entry.isDirectory() && depth < 5) walk(path, depth + 1);
		}
	};
	walk("", 0);
	return found.filter((path) => !/^tmp\/|^access\/[-0-9a-f]+\.sql$/.test(path));
}

/** Where a statement ends: before one of its changes, or after the answer. */
interface Kill {
	readonly change: number;
	readonly isTorn: boolean;
	/** The start after that does not come to its end either. */
	readonly startChange?: number;
}

let kills = 0;
let problems = 0;
const moments = new Map<string, number>();

class Run {
	readonly database: string;
	readonly done: string[] = [];
	/** Nothing more can be compared, although all is well. */
	isOver = false;

	constructor(database: string) {
		this.database = database;
	}

	async start(): Promise<void> {
		for (const server of [killed, other]) {
			const answer = await ask(server, "CREATE DATABASE {db}", this.database, { database: "default" });
			if (answer !== "") throw new Error(answer);
		}
	}

	async drop(): Promise<void> {
		for (const server of [killed, other]) {
			for (const sql of ["DROP DATABASE {db} CASCADE", "DROP USER IF EXISTS {db}_u", "DROP ROLE IF EXISTS {db}_r"]) {
				await ask(server, sql, this.database, { database: "default", force_drop_big_stream: "1" });
			}
		}
	}

	/** Runs a statement on both servers. The answers have to be the same. */
	async step(sql: string): Promise<boolean> {
		this.done.push(sql);
		const here = await ask(killed, sql, this.database);
		const there = await ask(other, sql, this.database);
		if (here === there) return true;
		return this.#complain([`the answer\n      is:        ${here.slice(0, 500)}\n      should be: ${there.slice(0, 500)}`]);
	}

	#complain(what: readonly string[]): false {
		problems++;
		console.log(`\n-- ${this.database}\n${this.done.join("\n")}\n${what.map((line) => `   ${line}`).join("\n")}`);
		return false;
	}

	async #restartOther(): Promise<void> {
		await other.stop();
		await other.start();
	}

	/** Runs a statement that the first server does not survive, and says whether all is well afterwards. */
	async kill(sql: string, choose: (changes: number) => Kill): Promise<boolean> {
		const { database } = this;
		// A new start brings back what DETACH took away.
		const isDetaching = [...this.done, sql].some((line) => line.startsWith("DETACH"));
		if (isDetaching) await this.#restartOther();
		const before = await settled(other, database);
		const first = await other.changes();
		const expected = await ask(other, sql, database);
		let after = await settled(other, database);
		const changes = (await other.changes()) - first;
		if (sql.startsWith("DETACH")) {
			await this.#restartOther();
			after = await settled(other, database);
		}
		const { change, isTorn, startChange = 0 } = choose(changes);
		this.done.push(`-- kill ${change}${isTorn ? " torn" : ""}${startChange ? ` start ${startChange}` : ""}`, sql);
		killed.forgetLastMoment();
		if (change > 0) await killed.killBefore(change, isTorn);
		let answer: string | undefined;
		try {
			answer = await ask(killed, sql, database);
		} catch (error) {
			if (!(error instanceof ServerGone)) throw error;
		}
		if (change === 0 || !(await killed.whenEnded(4000))) await killed.stop("SIGKILL");
		kills++;
		const moment = killed.lastMoment;
		const [what = ""] = moment.split("\n");
		const kind = `${kindOf(sql)}: ${what.replace(killed.data, "").replace(/[0-9a-f]{3,}|\d+/g, "#")}${answer === undefined ? "" : ", after the answer"}`;
		moments.set(kind, (moments.get(kind) ?? 0) + 1);
		if (startChange > 0) {
			killed.spawn({ CRASH_IN: String(startChange) });
			if (!(await killed.whenEnded(6000))) await killed.stop("SIGKILL");
		}
		const place = `   killed ${answer === undefined ? "before" : "after"} the answer, at: ${moment || "(from outside)"}`;
		try {
			await killed.start();
		} catch (error) {
			return this.#complain([`it does not start again: ${error}`, place]);
		}
		if (answer !== undefined && answer !== expected) {
			return this.#complain([`the answer\n      is:        ${answer.slice(0, 500)}\n      should be: ${expected.slice(0, 500)}`, place]);
		}
		let now = await settled(killed, database);
		const problemsOf = (wanted: typeof after): string[] => [
			...differences(comparable(now.view, now.tables), comparable(wanted.view, wanted.tables)),
			...lostRows(now.view, wanted.view, wanted.tables),
		];
		const isBefore = answer === undefined && problemsOf(before).length === 0;
		let wrong = isBefore ? [] : problemsOf(after);
		if (isBefore && problemsOf(after).length > 0) {
			// Nothing has happened, so it has to work now.
			const again = await ask(killed, sql, database);
			if (again !== expected)
				wrong.push(`the answer when it runs again\n      is:        ${again.slice(0, 500)}\n      should be: ${expected.slice(0, 500)}`);
			now = await settled(killed, database);
			wrong = [...wrong, ...problemsOf(after)];
		}
		if (wrong.length > 0 && answer === undefined && isPart(sql, before.view, now.view, after.view)) {
			// The servers are not the same any more.
			this.isOver = true;
			wrong = [];
		}
		const left = await leftovers(killed);
		if (left.length > 0) wrong.push(`left over: ${left.join(", ")}`);
		return wrong.length === 0 || this.#complain([...wrong, place]);
	}
}

const failure = (error: unknown, run: Run): void => {
	if (!(error instanceof ServerGone)) throw error;
	problems++;
	console.log(`\n-- ${error.message}\n${run.done.join("\n")}\n${killed.output.slice(-3000)}`);
};

process.on("exit", () => {
	for (const { isRunning, pid } of [killed, other]) if (isRunning) process.kill(pid!, "SIGKILL");
});
process.on("SIGTERM", () => process.exit(1));

async function startEmpty(): Promise<void> {
	for (const server of [killed, other]) if (server.isRunning) await server.stop();
	rmSync(options.folder!, { recursive: true, force: true });
	for (const server of [killed, other]) await server.start();
}

let databases = 0;
let statements = 0;
const nextDatabase = (): string => `k${options.seed}_${++databases}`;

async function runRandom(random: Random): Promise<boolean> {
	const run = new Run(nextDatabase());
	await run.start();
	const maker = new StatementMaker(random, { isKilled: true });
	const length = Math.ceil(Number(options.length) / 2) + random.below(Number(options.length));
	try {
		for (let i = 0; i < length; i++) {
			maker.tables = await tablesOf(other, run.database);
			const views = maker.tables.filter(isView).map(({ name }) => name);
			// Rows that a view has twice must not get into other tables.
			const copies = (sql: string): boolean => views.some((name) => new RegExp(`(FROM|AS|JOIN|table\\() ?(\\S+\\.)?${name}\\b`).test(sql));
			let sql = maker.make();
			while (!isMade(sql) || copies(sql)) sql = maker.make();
			statements++;
			const isKill = i > 0 && random.once(Number(options.kills));
			const choose = (changes: number): Kill => ({
				change: random.below(changes + 1),
				isTorn: random.once(3),
				...(random.once(5) && { startChange: 1 + random.below(12) }),
			});
			if (!(await (isKill ? run.kill(sql, choose) : run.step(sql)))) return false;
			if (run.isOver) break;
		}
		await run.drop();
	} catch (error) {
		failure(error, run);
		return false;
	}
	return true;
}

/** Runs the statements of a file. Gives the number of changes that the statement with `all` makes. */
async function runLines(lines: readonly string[], place?: number): Promise<number> {
	const run = new Run(nextDatabase());
	await run.start();
	let most = 0;
	let next: ((changes: number) => Kill) | undefined;
	try {
		for (const line of lines) {
			const [, change, torn, start] = /^-- kill (\d+|all)( torn)?(?: start (\d+))?/.exec(line) ?? [];
			if (change) {
				next = (changes) => {
					if (change === "all") most = changes;
					return { change: change === "all" ? place! : Number(change), isTorn: torn !== undefined, startChange: Number(start ?? 0) };
				};
			} else {
				statements++;
				const isWell = await (next ? run.kill(line, next) : run.step(line));
				next = undefined;
				if (!isWell) {
					await startEmpty();
					return most;
				}
				if (run.isOver) break;
			}
		}
		await run.drop();
	} catch (error) {
		failure(error, run);
		await startEmpty();
	}
	return most;
}

await startEmpty();
if (options.file) {
	for (const text of readFileSync(options.file, "utf8")
		.trim()
		.split(/\n\s*\n/)) {
		const lines = text.split("\n").filter((line) => line !== "");
		const most = await runLines(lines, 0);
		for (let place = 1; place <= most; place++) await runLines(lines, place);
	}
} else {
	for (let i = 0; i < Number(options.sequences); i++)
		if (!(await runRandom(new Random(Number(options.seed) * 1000 + i)))) await startEmpty();
}
for (const server of [killed, other]) await server.stop();
console.log(`\n${databases} sequences with ${statements} statements, ${kills} times killed, ${problems} problems`);
for (const [moment, times] of [...moments].sort((a, b) => b[1] - a[1])) console.log(`${String(times).padStart(4)}  ${moment}`);
// Timers of requests that were answered long ago would keep the process.
process.exit(0);
