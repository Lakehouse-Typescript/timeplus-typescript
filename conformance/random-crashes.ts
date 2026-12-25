/**
 * Runs random statements in an engine that keeps its files in memory, and copies the files before some of the changes that a statement makes
 * to them. An engine that starts on such a copy finds what a server finds that was killed at that moment. Everything has to be as before the
 * statement or as after it, and the statement has to work then. No server is started, so this tries many more moments than
 * `random-kills.ts`; what threads do is only seen there.
 *
 * node conformance/random-crashes.ts [--sequences=100] [--seed=1] [--first=1] [--length=25] [--moments=3] [--most=20] [--file=…]
 * `--first` is the number of the first sequence, to run one of them again, and `--moments` is how many copies are made for each statement.
 * With `--file` the statements come from a file: one per line, an empty line ends a sequence, and `{db}` is the name of the database; copies
 * are made before each change then.
 */
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { AccessControl } from "../src/access/access-control.ts";
import { Block } from "../src/common/block.ts";
import { encodeUtf8 } from "../src/common/bstr.ts";
import { DbError } from "../src/common/errors.ts";
import { LocalEngine } from "../src/engine.ts";
import { createOutput, formatSettingsFrom } from "../src/formats/index.ts";
import { QueryContext } from "../src/interpreter/context.ts";
import { executeQuery } from "../src/interpreter/execute.ts";
import { embeddedConfig } from "../src/server/config/embedded.ts";
import { loadConfig } from "../src/server/config/load.ts";
import { Configuration } from "../src/server/config/node.ts";
import { errorText } from "../src/server/error-text.ts";
import { MemoryFiles, type OpenFile } from "../src/storage/files.ts";
import { MaterializedViewTable } from "../src/storage/matview/table.ts";
import { MergeTreeTable } from "../src/storage/mergetree/table.ts";
import { StreamTable } from "../src/storage/stream/table.ts";
import type { Table } from "../src/storage/table.ts";
import { isMade, isPart, isQuiet, isView, leftovers, lookAt, problemsOf, uuidsQuery } from "./after-kill.ts";
import { type Asked, ask, kindOf, ServerGone, tablesOf, type View } from "./database-view.ts";
import { isCounting } from "./random-objects.ts";
import { Random } from "./random-queries.ts";
import { type Table as KnownTable, StatementMaker } from "./random-tables.ts";
import { type Answer, sleep } from "./server-process.ts";

const { values: options } = parseArgs({
	options: {
		sequences: { type: "string", default: "100" },
		seed: { type: "string", default: "1" },
		first: { type: "string", default: "1" },
		length: { type: "string", default: "25" },
		moments: { type: "string", default: "3" },
		most: { type: "string", default: "20" },
		file: { type: "string" },
	},
});

/** The files as they were right before a change. */
interface Moment {
	readonly what: string;
	readonly stack: string;
	readonly files: MemoryFiles;
}

function copyOf(files: MemoryFiles): MemoryFiles {
	const copy = new MemoryFiles();
	const walk = (folder: string): void => {
		for (const name of files.list(folder)) {
			const path = folder === "" ? name : `${folder}/${name}`;
			if (files.isFolder(path)) {
				copy.makeFolder(path);
				walk(path);
			} else copy.write(path, files.read(path));
		}
	};
	walk("");
	return copy;
}

/** Files that do in steps what a disk does in steps, and are copied before some of them. */
class WatchedFiles extends MemoryFiles {
	/** Says for a change whether the files are to be copied before it. */
	onChange: ((change: number) => boolean) | undefined;
	readonly moments: Moment[] = [];
	changes = 0;

	/** `half` makes a part of the change in the copy. */
	#before(what: string, half?: (files: MemoryFiles) => void): void {
		if (!this.onChange?.(++this.changes)) return;
		const files = copyOf(this);
		const stack = new Error().stack!;
		this.moments.push({ what, stack, files });
		if (!half) return;
		const torn = copyOf(files);
		half(torn);
		this.moments.push({ what: `${what} (half of it)`, stack, files: torn });
	}

	override write(path: string, bytes: Uint8Array): void {
		const temporary = `${path}.tmp`;
		this.#before(`write ${temporary}`, (files) => files.write(temporary, bytes.subarray(0, bytes.length >> 1)));
		super.write(temporary, bytes);
		this.#before(`rename ${temporary}`);
		super.remove(path);
		super.rename(temporary, path);
	}

	override open(path: string, mode: "read" | "write"): OpenFile {
		if (mode === "write" && !this.exists(path)) this.#before(`create ${path}`);
		const file = super.open(path, mode);
		if (mode === "read") return file;
		const writeHalf = (offset: number, bytes: Uint8Array) => (files: MemoryFiles) => {
			if (files.exists(path)) files.open(path, "write").write(offset, bytes.subarray(0, bytes.length >> 1));
		};
		return {
			path,
			size: () => file.size(),
			read: (offset, length) => file.read(offset, length),
			sync: () => {},
			close: () => file.close(),
			append: (bytes) => {
				this.#before(`append to ${path}`, writeHalf(file.size(), bytes));
				file.append(bytes);
			},
			write: (offset, bytes) => {
				this.#before(`write ${path}`, writeHalf(offset, bytes));
				file.write(offset, bytes);
			},
			truncate: (size) => {
				this.#before(`truncate ${path}`);
				file.truncate(size);
			},
		};
	}

	override makeFolder(path: string): void {
		if (!this.exists(path)) this.#before(`make the folder ${path}`);
		super.makeFolder(path);
	}

	override rename(from: string, to: string): void {
		this.#before(`rename ${from} to ${to}`);
		super.rename(from, to);
	}

	override link(from: string, to: string): void {
		this.#before(`link ${from} to ${to}`);
		super.link(from, to);
	}

	override remove(path: string): void {
		if (!this.exists(path)) return;
		const inside = this.isFolder(path) ? this.list(path) : [];
		const half = (files: MemoryFiles): void => {
			for (const name of inside.filter((_, i) => i % 2 === 0)) files.remove(`${path}/${name}`);
		};
		this.#before(`remove ${path}`, inside.length > 0 ? half : undefined);
		super.remove(path);
	}
}

const config = new Configuration(loadConfig("config.xml", embeddedConfig));
const client = { interface: "http", httpMethod: "post", address: "127.0.0.1" } as const;

/** An engine that answers like a server with the users of Proton's own configuration. */
class EngineServer implements Asked {
	readonly isReal = false;
	readonly url = "http://127.0.0.1:1";
	readonly files: MemoryFiles;
	readonly engine: LocalEngine;
	readonly errors: string[] = [];

	private constructor(files: MemoryFiles) {
		this.files = files;
		this.engine = new LocalEngine({
			files,
			access: new AccessControl({ config, files }),
			log: (level, source, text) => {
				if (level === "error" && source !== "AccessControl") this.errors.push(`${source}: ${text}`);
			},
		});
	}

	static async start(files: MemoryFiles): Promise<EngineServer> {
		const server = new EngineServer(files);
		await server.engine.start();
		return server;
	}

	async query(sql: string, given: Readonly<Record<string, string>>): Promise<Answer> {
		const { user = "proton", database = "default", default_format: format = "TabSeparated", wait_end_of_query: _, ...changes } = given;
		try {
			const password = user === "proton" ? "proton@t+" : "";
			const session = await this.engine.access!.logIn(this.engine, user, { kind: "password", password }, client);
			session.isPassing = true;
			session.currentDatabase = database;
			const settings = session.settings.clone();
			for (const [name, value] of Object.entries(changes)) settings.set(name, value);
			const context = new QueryContext(session, { settings });
			const { header, rows, format: wanted = format } = await executeQuery(encodeUtf8(sql), context);
			if (!rows) return { code: 0, text: "" };
			const output = createOutput(wanted, header, formatSettingsFrom(context.settings));
			for await (const chunk of rows) {
				const columns = header.map(({ name, type }, i) => ({ name, type, column: chunk.columns[i]!.full() }));
				output.write(new Block(columns, chunk.rows));
			}
			output.finish();
			return { code: 0, text: new TextDecoder().decode(output.take()) };
		} catch (error) {
			if (!(error instanceof DbError)) throw error;
			return { code: error.code, text: errorText(error) };
		}
	}

	*#tables(): Iterable<Table | undefined> {
		for (const database of this.engine.catalog.databases()) {
			for (const name of database.tableNames()) {
				const table = database.table(name);
				yield table;
				if (table instanceof MaterializedViewTable) yield table.inner;
			}
		}
	}

	/** Waits until the views have read all that there is, but not for those that cannot work. */
	async views(): Promise<void> {
		const isBehind = (table: Table | undefined): boolean => {
			if (!(table instanceof MaterializedViewTable)) return false;
			const { status, sources, error } = table.pipeline.facts;
			if (status !== "Executing") return error === undefined && status !== "Paused" && status !== "Error";
			return sources.some(({ processed, saved, available }) => Math.max(processed.end, saved) < available.end);
		};
		const end = Date.now() + 5000;
		while ([...this.#tables()].some(isBehind) && Date.now() < end) await sleep(10);
	}

	/** Puts the rows of all streams into their parts. */
	async flush(): Promise<void> {
		for (const table of this.#tables()) if (table instanceof StreamTable) await table.flush();
	}

	/** Keeps the files of all parts, as a query does that reads them. */
	hold(): () => void {
		const releases: (() => void)[] = [];
		for (const table of this.#tables()) {
			const storages = table instanceof StreamTable ? table.shards.map(({ storage }) => storage) : [table];
			for (const storage of storages) if (storage instanceof MergeTreeTable) releases.push(storage.store.parts.hold());
		}
		return () => {
			for (const release of releases) release();
		};
	}
}

/** Looks until nothing changes any more. */
async function settled(server: EngineServer, database: string): Promise<{ view: View; tables: KnownTable[] }> {
	const tables = await tablesOf(server, database);
	const hasViews = tables.some(({ engine }) => engine === "MaterializedView");
	// A view keeps rows for a table with parts for up to a second, and tells new counts every two seconds.
	const isLate = tables.some(({ engine, isFilled }) => isFilled && engine !== "Stream");
	const patience = tables.some(({ name }) => isCounting(name)) ? 2500 : isLate ? 1200 : 30;
	await server.views();
	if (hasViews) await sleep(patience);
	await server.flush();
	let view = await lookAt(server, database, tables);
	for (let i = 0; i < 40 && (hasViews || !isQuiet(view)); i++) {
		await sleep(hasViews ? 50 : 5);
		await server.views();
		await server.flush();
		const next = await lookAt(server, database, tables);
		const isSame = [...view].every(([name, text]) => next.get(name) === text);
		view = next;
		if (isSame && isQuiet(view)) break;
	}
	return { view, tables };
}

type State = Awaited<ReturnType<typeof settled>>;

const compare = (now: State, wanted: State): string[] => problemsOf(now.view, wanted.view, wanted.tables);

let copies = 0;
let problems = 0;
/** What was found, by the kind of the statement and of the moment. */
const known = new Map<string, number>();

function complain(database: string, done: readonly string[], what: readonly string[], place: string): void {
	const kind = `${kindOf(done.at(-1)!)} | ${place.replace(/[0-9a-f]{8}-[-0-9a-f]+|\d+/g, "#")} | ${what[0]!.split("\n")[0]!.replace(/\d+/g, "#")}`;
	const times = (known.get(kind) ?? 0) + 1;
	known.set(kind, times);
	problems++;
	if (times === 1) console.log(`\n-- ${database}, before ${place}\n${done.join("\n")}\n${what.map((line) => `   ${line}`).join("\n")}`);
}

interface Step {
	readonly sql: string;
	readonly answer: string;
	readonly before: State;
	readonly after: State;
	/** The copy was made after the answer. */
	readonly isAnswered: boolean;
}

/** Starts on the files of a moment and says what is wrong there. */
async function check(
	{ files }: Moment,
	database: string,
	{ sql, answer, before, after, isAnswered }: Step,
	random: Random,
): Promise<string[]> {
	copies++;
	const wrong: string[] = [];
	let used = files;
	// Now and then the start does not come to its end either.
	if (random.once(4)) {
		const watched = new WatchedFiles();
		copyInto(files, watched);
		const change = 1 + random.below(15);
		watched.onChange = (i) => i === change;
		const server = await EngineServer.start(watched);
		await server.engine.stop();
		const [moment] = watched.moments;
		if (moment) {
			wrong.push(`(it also ended while it started, before ${moment.what})`);
			used = moment.files;
		}
	}
	const notes = wrong.length;
	const server = await EngineServer.start(used);
	let now = await settled(server, database);
	const [, failed] = /^CREATE MATERIALIZED VIEW (?:IF NOT EXISTS )?(\w+)/.exec(answer.startsWith("Code:") ? sql : "") ?? [];
	if (failed !== undefined && !isAnswered && !before.view.has(`SHOW CREATE ${failed}`) && now.view.has(`SHOW CREATE ${failed}`)) {
		// The view was made, and its first run had not failed yet.
		await ask(server, `DROP VIEW ${failed}`, database);
		now = await settled(server, database);
	}
	const fromBefore = isAnswered ? [] : compare(now, before);
	const isBefore = !isAnswered && fromBefore.length === 0;
	const found = isBefore ? [] : compare(now, after);
	if (found.length > 0 && !isAnswered && fromBefore.length < found.length) {
		found.splice(0, found.length, "(compared with what was before)", ...fromBefore);
	}
	let isOver = false;
	if (isBefore && compare(now, after).length > 0) {
		// Nothing has happened, so it has to work now.
		const again = await ask(server, sql, database);
		if (again !== answer) {
			found.push(`the answer when it runs again\n      is:        ${again.slice(0, 500)}\n      should be: ${answer.slice(0, 500)}`);
		}
		now = await settled(server, database);
		found.push(...compare(now, after));
	} else if (found.length > 0 && !isAnswered && isPart(sql, after.tables, before.view, now.view, after.view)) {
		isOver = true;
		found.length = 0;
	}
	wrong.push(...found);
	const uuids = await server.query(uuidsQuery, {});
	const left = leftovers(server.files, new Set(uuids.text.split("\n")));
	if (left.length > 0) wrong.push(`left over: ${left.join(", ")}`);
	await server.engine.stop();
	if (wrong.length === notes && !isOver) {
		// What it has made of the files is good for the next start too.
		const next = await EngineServer.start(server.files);
		const last = await settled(next, database);
		wrong.push(...compare(last, now).map((line) => `after one more start: ${line}`));
		await next.engine.stop();
	}
	if (wrong.length > notes && server.errors.length > 0) wrong.push(`errors: ${server.errors.slice(0, 3).join("\n           ")}`);
	return wrong.length > notes ? wrong : [];
}

function copyInto(from: MemoryFiles, to: MemoryFiles): void {
	const walk = (folder: string): void => {
		for (const name of from.list(folder)) {
			const path = folder === "" ? name : `${folder}/${name}`;
			if (from.isFolder(path)) {
				to.makeFolder(path);
				walk(path);
			} else to.write(path, from.read(path));
		}
	};
	walk("");
}

/** Runs a sequence. `next` gives a statement for the tables that there are, or nothing at the end. */
async function run(
	database: string,
	next: (tables: readonly KnownTable[]) => string | undefined,
	random: Random,
	isEach: boolean,
): Promise<number> {
	const done: string[] = [];
	const watched = await EngineServer.start(new WatchedFiles());
	const other = await EngineServer.start(new MemoryFiles());
	const files = watched.files as WatchedFiles;
	const both = [watched, other] as const;
	for (const server of both) await ask(server, "CREATE DATABASE {db}", database, { database: "default" });
	let before = await settled(other, database);
	const most = Number(options.moments);
	try {
		for (let sql = next(before.tables); sql !== undefined; sql = next(before.tables)) {
			done.push(sql);
			files.changes = 0;
			files.moments.length = 0;
			// Each change has the same chance, however many there will be.
			files.onChange = (change) => {
				if (isEach || change <= most) return true;
				const place = random.below(change);
				if (place >= most) return false;
				files.moments.splice(random.below(files.moments.length), 1);
				return true;
			};
			const release = random.once(3) ? watched.hold() : undefined;
			const here = await ask(watched, sql, database);
			const during = files.moments.length;
			// Rows that are only in the log go into parts, now and then together with those of later statements.
			if (random.once(2)) await watched.flush();
			files.onChange = undefined;
			const answer = await ask(other, sql, database);
			if (here !== answer) {
				complain(
					database,
					done,
					[`the answer\n      is:        ${here.slice(0, 500)}\n      should be: ${answer.slice(0, 500)}`],
					"nothing",
				);
				break;
			}
			const after = await settled(other, database);
			const moments = files.moments.splice(0);
			moments.push({ what: "what comes after the answer", stack: "", files: copyOf(files) });
			release?.();
			const checks = moments.map((moment, i) => async () => {
				const isAnswered = i >= during;
				const wrong = await check(moment, database, { sql, answer, before, after, isAnswered }, new Random(random.below(1e9)));
				if (wrong.length > 0) complain(database, done, wrong, moment.what + (isAnswered ? ", after the answer" : ""));
			});
			// Most of the time is spent waiting.
			while (checks.length > 0) await Promise.all(checks.splice(0, 6).map((check) => check()));
			before = after;
		}
	} catch (error) {
		if (!(error instanceof ServerGone)) throw new Error(`After ${done.join("\n")}`, { cause: error });
	}
	for (const server of both) await server.engine.stop();
	return done.length;
}

let statements = 0;
let sequences = 0;
const start = Date.now();
if (options.file) {
	const texts = readFileSync(options.file, "utf8")
		.trim()
		.split(/\n\s*\n/);
	for (const text of texts) {
		const lines = text.split("\n").filter((line) => line !== "" && !line.startsWith("--"));
		statements += await run(`k${++sequences}`, () => lines.shift(), new Random(sequences), true);
	}
} else {
	sequences = Number(options.first) - 1;
	const last = sequences + Number(options.sequences);
	for (let i = sequences; i < last && known.size < Number(options.most); i++) {
		const random = new Random(Number(options.seed) * 1000 + i);
		const maker = new StatementMaker(random, { isKilled: true });
		let left = Math.ceil(Number(options.length) / 2) + random.below(Number(options.length));
		const next = (tables: readonly KnownTable[]): string | undefined => {
			if (left-- === 0) return undefined;
			maker.tables = tables;
			const views = tables.filter(isView).map(({ name }) => name);
			// Rows that a view has twice must not get into other tables.
			const isCopy = (sql: string): boolean => views.some((name) => new RegExp(`(FROM|AS|JOIN|table\\() ?(\\S+\\.)?${name}\\b`).test(sql));
			// Tasks run when they want to, and merges take away rows that are too old.
			const isLater = (sql: string): boolean => /\bTASK\b|INTERVAL 1 DAY/.test(sql);
			// A paused view runs again after a start.
			const isWanted = (sql: string): boolean => isMade(sql) && !isCopy(sql) && !isLater(sql) && !/^(DETACH|ATTACH|SYSTEM PAUSE)/.test(sql);
			let sql = maker.make();
			while (!isWanted(sql)) sql = maker.make();
			return sql;
		};
		statements += await run(`k${options.seed}_${++sequences}`, next, random, false);
	}
}
const seconds = Math.round((Date.now() - start) / 1000);
console.log(`\n${sequences} sequences with ${statements} statements, ${copies} copies, ${problems} problems in ${seconds} s`);
for (const [kind, times] of [...known].sort((a, b) => b[1] - a[1])) console.log(`${String(times).padStart(4)}  ${kind}`);
// Timers of requests that were answered long ago would keep the process.
process.exit(0);
