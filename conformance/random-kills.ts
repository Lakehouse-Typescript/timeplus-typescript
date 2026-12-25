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
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { DiskFiles } from "../src/storage/disk-files.ts";
import { isMade, isPart, isQuiet, isView, leftovers, lookAt, problemsOf, uuidsQuery } from "./after-kill.ts";
import { ask, kindOf, ServerGone, tablesOf, type View } from "./database-view.ts";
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

/** Milliseconds until rows of the log are in the parts for sure. */
const FLUSH = 2200;

/** Looks until the rows of streams are in the tables and nothing changes any more. */
async function settled(server: ServerProcess, database: string): Promise<{ view: View; tables: Table[] }> {
	const tables = await tablesOf(server, database);
	if (tables.some(({ engine }) => /Stream|MaterializedView/.test(engine))) await sleep(FLUSH);
	let view = await lookAt(server, database, tables);
	for (let i = 0; i < 20; i++) {
		await sleep(200);
		const next = await lookAt(server, database, tables);
		const isSame = [...view].every(([name, text]) => next.get(name) === text);
		view = next;
		if (isSame && isQuiet(view)) break;
	}
	return { view, tables };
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

	/** Files of a merge that runs now are gone a little later. */
	async #leftovers(server: ServerProcess): Promise<string[]> {
		const look = async (): Promise<string[]> => leftovers(new DiskFiles(server.data), new Set((await server.run(uuidsQuery)).split("\n")));
		const found = await look();
		if (found.length === 0) return found;
		await sleep(3000);
		const later = new Set(await look());
		return found.filter((path) => later.has(path));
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
		const compare = (wanted: typeof after): string[] => problemsOf(now.view, wanted.view, wanted.tables);
		const isBefore = answer === undefined && compare(before).length === 0;
		let wrong = isBefore ? [] : compare(after);
		if (isBefore && compare(after).length > 0) {
			// Nothing has happened, so it has to work now.
			const again = await ask(killed, sql, database);
			if (again !== expected)
				wrong.push(`the answer when it runs again\n      is:        ${again.slice(0, 500)}\n      should be: ${expected.slice(0, 500)}`);
			now = await settled(killed, database);
			wrong = [...wrong, ...compare(after)];
		}
		if (wrong.length > 0 && answer === undefined && isPart(sql, after.tables, before.view, now.view, after.view)) {
			// The servers are not the same any more.
			this.isOver = true;
			wrong = [];
		}
		const left = await this.#leftovers(killed);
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
