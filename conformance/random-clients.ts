/**
 * Several clients insert into the same tables, read, change, rename, drop and make them again at the same time. Nobody knows in which
 * order that happens, so the answers are not compared with those of another server. Instead some things have to hold always:
 *
 * - the rows of an INSERT that was answered are there once, and those of one that failed are there once or not at all,
 * - a query sees all rows of an INSERT or none, and an UPDATE in all of them or in none,
 * - a query sees what was answered before it started,
 * - a query that does not end gives the rows of each INSERT once, and all that come after its start,
 * - a view has the rows of each INSERT once, also if it had a pause,
 * - errors say something about the statement, and nothing about the inside of the server,
 * - every statement comes to an end, and so does the server; after the next start everything is as it was.
 *
 * Every table has a number, which is the default of a column, so a row says to which table it was written even if that has another name now.
 *
 * node conformance/random-clients.ts [--folder=/tmp/random-clients] [--program=…] [--port=27240] [--rounds=10] [--seed=1] [--clients=3]
 *   [--seconds=15]
 * All statements of a round stand in a file of `<folder>-logs`, with the time when they were sent and answered.
 */
import { appendFileSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { Random } from "./random-queries.ts";
import { type Answer, ServerProcess, sleep } from "./server-process.ts";

const { values: options } = parseArgs({
	options: {
		folder: { type: "string", default: "/tmp/random-clients" },
		program: { type: "string" },
		port: { type: "string", default: "27240" },
		rounds: { type: "string", default: "10" },
		seed: { type: "string", default: "1" },
		clients: { type: "string", default: "3" },
		seconds: { type: "string", default: "15" },
	},
});

const server = new ServerProcess({ folder: options.folder!, port: Number(options.port), program: options.program });

const logs = `${options.folder}-logs`;

/** Milliseconds that a statement may take. */
const PATIENCE = 30_000;
/** Words that no error for a user has. */
const inside =
	/undefined|not a function|is not iterable|Cannot read propert|Cannot access|before initialization|ERR_|ENOENT|EEXIST|ENOTEMPTY|EBADF|AssertionError|Invalid (array|typed)|out of (range|bounds)|Maximum call|TypeError|RangeError|LOGICAL_ERROR/;

/** From the moment when a statement was sent to the one when it was answered. */
interface Span {
	readonly start: number;
	end: number;
}

interface Table {
	readonly number: number;
	readonly isStream: boolean;
	readonly shards: number;
	/** The names it had, each with the time when it certainly had it not any more. */
	readonly names: { readonly name: string; readonly from: number; until: number }[];
	/** Statements that took all rows away: TRUNCATE and DROP. */
	readonly wipes: Span[];
	/** Numbers of the INSERTs whose rows were deleted. */
	readonly deleted: Set<number>;
	isGone: boolean;
}

interface Insert extends Span {
	readonly number: number;
	readonly rows: number;
	readonly name: string;
	readonly isAnswered: boolean;
	readonly tables: readonly Table[];
}

interface MatView {
	readonly name: string;
	readonly target: string;
	readonly source: Table;
	/** Since when it certainly gets all rows. */
	readonly from: number;
	isGone: boolean;
}

/** One at a time, for statements that change which tables there are. */
class Turn {
	#last: Promise<unknown> = Promise.resolve();

	take<T>(work: () => Promise<T>): Promise<T> {
		const result = this.#last.then(work);
		this.#last = result.catch(() => {});
		return result;
	}
}

const allNames = ["t1", "t2", "t3"] as const;

/** What is there of each INSERT, and by how many updates its rows differ. Threads may count that. */
const countsOf = (from: string): string =>
	`SELECT batch, any(tab), count(), any(n), max(a) - min(a) FROM ${from} GROUP BY batch, tab ORDER BY batch`;
let problems = 0;
let statementCount = 0;
const counts = new Map<string, number>();
const codes = new Map<string, number>();

class Round {
	readonly #random: Random;
	readonly #database: string;
	readonly #turn = new Turn();
	readonly #tables: Table[] = [];
	readonly #inserts: Insert[] = [];
	readonly #views: MatView[] = [];
	readonly #running = new Map<string, string>();
	readonly #lives = new Set<Promise<void>>();
	#numbers = 0;
	/** Statements that changed or deleted old rows, or gave one of their columns another name. */
	readonly #changes: Span[] = [];
	#ids = 0;
	#isOver = false;

	constructor(database: string, random: Random) {
		this.#database = database;
		this.#random = random;
	}

	#complain(what: string): void {
		problems++;
		this.#note("", `!! ${what}`);
		console.log(`-- ${this.#database}: ${what}`);
	}

	#note(id: string, text: string): void {
		const line = `${(performance.now() / 1000).toFixed(3)} ${id} ${text.replaceAll("\n", " ").slice(0, 300)}`;
		appendFileSync(join(logs, `${this.#database}.log`), `${line}\n`);
	}

	/** Runs a statement and looks at its error. */
	async #ask(sql: string, settings: Readonly<Record<string, string>> = {}): Promise<Answer & Span> {
		const id = `${this.#database}_${++this.#ids}`;
		statementCount++;
		const start = performance.now();
		this.#running.set(id, sql);
		this.#note(id, `> ${sql}`);
		const query = server.query(sql, { database: this.#database, query_id: id, mutations_sync: "2", ...settings });
		const answer = await Promise.race([query, sleep(PATIENCE).then((): Answer => ({ code: -3, text: "no answer" }))]);
		this.#running.delete(id);
		const end = performance.now();
		const { code, text } = answer;
		this.#note(id, `< ${code === 0 ? "" : text}`);
		if (code === -3) this.#complain(`no end after ${PATIENCE} ms: ${sql}`);
		else if (code === -1) throw new Error(`The server is gone: ${text} <- ${sql}\n${server.output.slice(-3000)}`);
		else if (code !== 0) {
			const name = /\(([A-Z_]+)\)[^(]*(\(version|$)/.exec(text)?.[1] ?? "?";
			codes.set(name, (codes.get(name) ?? 0) + 1);
			if (inside.test(text)) this.#complain(`an error of the inside: ${text.slice(0, 1500)}\n   <- ${sql}`);
		}
		return { ...answer, start, end };
	}

	/** Tables that have had this name at some time from `start` to `end`. */
	#candidates(name: string, { start, end }: Span): Table[] {
		return this.#tables.filter(({ names }) => names.some((own) => own.name === name && own.from <= end && own.until >= start));
	}

	#current(name: string): Table | undefined {
		return this.#tables.find(({ names, isGone }) => !isGone && names.at(-1)!.name === name);
	}

	async #create(name: string): Promise<void> {
		const random = this.#random;
		const number = ++this.#numbers;
		const isStream = random.once(2);
		const shards = isStream && random.once(4) ? 2 : 1;
		const columns = `(id uint64, batch uint32, n uint32, a int64, b string DEFAULT 'b', tab uint32 DEFAULT ${number})`;
		const how = isStream
			? shards > 1
				? " SETTINGS shards = 2"
				: ""
			: ` ENGINE = MergeTree ORDER BY ${random.pick(["id", "batch", "tuple_cast()"])}${random.once(3) ? " SETTINGS min_bytes_for_wide_part = 0" : ""}`;
		const table: Table = {
			number,
			isStream,
			shards,
			names: [{ name, from: performance.now(), until: Number.POSITIVE_INFINITY }],
			wipes: [],
			deleted: new Set(),
			isGone: false,
		};
		// Others can use it before the answer is here.
		this.#tables.push(table);
		const { code } = await this.#ask(`CREATE STREAM ${name} ${columns}${how}`);
		if (code !== 0) table.isGone = true;
	}

	/** Statements that change which tables there are. */
	async #changeTables(): Promise<void> {
		const random = this.#random;
		const free = allNames.filter((name) => !this.#current(name));
		const used = allNames.filter((name) => this.#current(name));
		if (used.length === 0 || (free.length > 0 && random.once(2))) return this.#create(random.pick(free));
		const name = random.pick(used);
		const table = this.#current(name)!;
		if (random.once(3)) {
			const span = await this.#ask(`TRUNCATE STREAM ${name}`);
			table.wipes.push(span);
		} else if (random.once(2)) {
			const wipe: Span = { start: performance.now(), end: Number.POSITIVE_INFINITY };
			table.wipes.push(wipe);
			const span = await this.#ask(`DROP STREAM ${name}`);
			if (span.code === 0) {
				wipe.end = span.end;
				table.isGone = true;
				table.names.at(-1)!.until = span.end;
				if (random.once(2)) await this.#create(name);
			} else table.wipes.pop();
		} else if (free.length > 0) await this.#rename([[name, random.pick(free)]]);
		else {
			const other = random.pick(used.filter((another) => another !== name));
			await this.#rename([
				[name, "t0"],
				[other, name],
				["t0", other],
			]);
		}
	}

	async #rename(pairs: readonly (readonly [from: string, to: string])[]): Promise<void> {
		const start = performance.now();
		const touched = new Map<string, Table>();
		for (const [from, to] of pairs) {
			const table = touched.get(from) ?? this.#current(from)!;
			touched.set(to, table);
			// It can have the name before the answer is here.
			table.names.push({ name: to, from: start, until: Number.POSITIVE_INFINITY });
		}
		const { end } = await this.#ask(`RENAME STREAM ${pairs.map(([from, to]) => `${from} TO ${to}`).join(", ")}`);
		// After an error some of the tables have new names.
		const { text } = await this.#ask(
			"SELECT table, default_expression FROM system.columns WHERE database = current_database() AND name = 'tab'",
		);
		const now = new Map(text.split("\n").map((line) => line.split("\t") as [string, string]));
		for (const table of new Set(touched.values())) {
			for (const own of table.names) if (own.until > end) own.until = end;
			const [name] = [...now].find(([, number]) => Number(number) === table.number) ?? [];
			if (name) table.names.push({ name, from: start, until: Number.POSITIVE_INFINITY });
			else this.#complain(`table ${table.number} is gone after RENAME`);
		}
	}

	async #changeViews(): Promise<void> {
		const random = this.#random;
		const views = this.#views.filter(({ isGone }) => !isGone);
		if (views.length > 0 && random.once(3)) {
			const view = random.pick(views);
			const { code } = await this.#ask(`DROP VIEW ${view.name}`);
			if (code === 0) view.isGone = true;
			return;
		}
		if (views.length >= 2) return;
		const sources = this.#tables.filter(({ isGone, isStream }) => !isGone && isStream);
		if (sources.length === 0) return;
		const source = random.pick(sources);
		const number = ++this.#numbers;
		const target = `target${number}`;
		await this.#ask(`CREATE STREAM ${target} (id uint64, batch uint32, n uint32, tab uint32)`);
		const from = source.names.at(-1)!.name;
		const { code, end } = await this.#ask(`CREATE MATERIALIZED VIEW v${number} INTO ${target} AS SELECT id, batch, n, tab FROM ${from}`);
		if (code === 0) this.#views.push({ name: `v${number}`, target, source, from: end, isGone: false });
	}

	async #insert(): Promise<void> {
		const random = this.#random;
		const name = random.pick(allNames);
		const number = ++this.#numbers;
		const rows = random.once(4) ? 1 + random.below(20_000) : 1 + random.below(50);
		const { code, start, end } = await this.#ask(
			`INSERT INTO ${name} (id, batch, n) SELECT number, ${number}, ${rows} FROM numbers(${rows})`,
			random.once(4) ? { max_block_size: "1000000", max_insert_threads: "2" } : {},
		);
		const span = { start, end };
		const tables = this.#candidates(name, span);
		this.#inserts.push({ number, rows, name, isAnswered: code === 0, tables, ...span });
		if (code === 0 && tables.length === 0) this.#complain(`INSERT ${number} into ${name} went into no table that is known`);
	}

	/** Compares the rows of each INSERT with what must and what can be there. */
	#check(what: string, text: string, table: Table | undefined, seen: Span, options: { all: boolean; whole: boolean }): void {
		const found = new Map<number, string[]>();
		for (const line of text === "" ? [] : text.split("\n")) {
			const [batch, tab, count, n, updates] = line.split("\t") as [string, string, string, string, string];
			found.set(Number(batch), [...(found.get(Number(batch)) ?? []), tab]);
			const place = `INSERT ${batch} with ${n} rows into table ${tab}`;
			if (Number(count) > Number(n)) this.#complain(`${what}: ${place} is there with ${count} rows`);
			else if (Number(count) < Number(n) && options.whole) this.#complain(`${what}: ${place} is there with ${count} rows only`);
			if (Number(updates) > 0) this.#complain(`${what}: ${place} has seen an UPDATE only in some of its rows`);
			if (table && Number(tab) !== table.number) this.#complain(`${what}: ${place} is in table ${table.number}`);
		}
		if (!options.all || !table) return;
		for (const { number, rows, isAnswered, tables, end } of this.#inserts) {
			if (!isAnswered || end > seen.start || tables.length !== 1 || tables[0] !== table) continue;
			if (found.has(number) || table.deleted.has(number) || table.wipes.some((wipe) => wipe.end >= end - PATIENCE)) continue;
			this.#complain(`${what}: INSERT ${number} with ${rows} rows into table ${table.number} is lost`);
		}
	}

	async #select(): Promise<void> {
		const random = this.#random;
		const name = random.pick(allNames);
		const isMerging = random.once(6);
		const answer = await this.#ask(`${countsOf(name)} SETTINGS query_mode = 'table'`);
		if (answer.code !== 0) return;
		const tables = this.#candidates(name, answer);
		const [table] = tables;
		if (tables.length !== 1) return this.#check(`SELECT from ${name}`, answer.text, undefined, answer, { all: false, whole: false });
		// Rows of streams come into the table a while after the answer, and each shard for itself.
		this.#check(`SELECT from ${name}`, answer.text, table, answer, { all: !table!.isStream, whole: table!.shards === 1 });
		if (isMerging) await this.#ask(`OPTIMIZE STREAM ${name} FINAL`);
	}

	async #alter(): Promise<void> {
		const random = this.#random;
		const name = random.pick(allNames);
		const change = async (sql: string): Promise<void> => {
			const span = { start: performance.now(), end: Number.POSITIVE_INFINITY };
			this.#changes.push(span);
			span.end = (await this.#ask(sql)).end;
		};
		if (random.once(4)) {
			// It has to be known before that the rows can go away.
			const { number } = this.#inserts.length > 0 ? random.pick(this.#inserts) : { number: 0 };
			for (const table of this.#tables) table.deleted.add(number);
			await change(random.once(2) ? `ALTER STREAM ${name} DELETE WHERE batch = ${number}` : `DELETE FROM ${name} WHERE batch = ${number}`);
			return;
		}
		const command = random.pick([
			"UPDATE a = a + 1 WHERE 1",
			"UPDATE a = a + 1 WHERE 1",
			"ADD COLUMN IF NOT EXISTS c int32 DEFAULT 7",
			"DROP COLUMN IF EXISTS c",
			"RENAME COLUMN IF EXISTS b TO d",
			"RENAME COLUMN IF EXISTS d TO b",
			"MODIFY COLUMN b low_cardinality(string)",
			"MODIFY COLUMN b string",
			"ADD INDEX IF NOT EXISTS i batch TYPE minmax",
			"DROP INDEX IF EXISTS i",
			"MODIFY COMMENT 'other'",
		]);
		const sql = `ALTER STREAM ${name} ${command}`;
		await (/^(UPDATE|RENAME)/.test(command) ? change(sql) : this.#ask(sql));
	}

	/** Reads a stream for a while. */
	async #live(): Promise<void> {
		const random = this.#random;
		const name = random.pick(allNames);
		if (!this.#current(name)?.isStream) return;
		const id = `${this.#database}_live${++this.#ids}`;
		const isFromStart = random.once(3);
		const sql = `SELECT batch, tab, n FROM ${name}${isFromStart ? " SETTINGS seek_to = 'earliest'" : ""}`;
		const rows = new Map<string, number>();
		const abort = new AbortController();
		const start = performance.now();
		this.#note(id, `> ${sql}`);
		this.#running.set(id, sql);
		let error = "";
		let isEnded = false;
		const reading = (async () => {
			let rest = "";
			const decoder = new TextDecoder();
			const take = (line: string): void => {
				if (line === "") return;
				if (/^Code: \d+\. DB::/.test(line)) error = line;
				else rows.set(line, (rows.get(line) ?? 0) + 1);
			};
			try {
				const response = await server.request(sql, { database: this.#database, query_id: id }, abort.signal);
				for await (const bytes of response.body!) {
					const lines = (rest + decoder.decode(bytes, { stream: true })).split("\n");
					rest = lines.pop()!;
					lines.forEach(take);
				}
			} catch (reason) {
				if (!abort.signal.aborted) error = String((reason as Error).cause ?? reason);
			}
			take(rest);
			isEnded = true;
		})();
		// It is certain that it has begun when the server knows it.
		let ready = Number.POSITIVE_INFINITY;
		const begin = async (): Promise<void> => {
			for (let i = 0; i < 100 && !isEnded; i++) {
				const { text } = await server.query(`SELECT count() FROM system.processes WHERE query_id = '${id}'`);
				if (text === "1") {
					await sleep(300);
					ready = performance.now();
					return;
				}
				await sleep(20);
			}
		};
		await begin();
		await sleep(random.below(5000));
		const until = performance.now();
		await sleep(1000);
		const hadEnded = isEnded;
		abort.abort();
		await reading;
		this.#running.delete(id);
		this.#note(id, `< ${hadEnded ? "ended" : "left"} ${error}`);
		if (inside.test(error)) this.#complain(`an error of the inside: ${error.slice(0, 1500)}\n   <- ${sql}`);
		const times = isFromStart ? this.#timesOfOld(this.#candidates(name, { start, end: ready }), start) : 1;
		const found = new Map<number, number>();
		for (const [line, count] of rows) {
			const [batch, tab, n] = line.split("\t").map(Number) as [number, number, number];
			found.set(batch, count);
			if (count > n * times) this.#complain(`live query ${id} gave ${count} rows of INSERT ${batch} with ${n} rows into table ${tab}`);
		}
		const [table, ...others] = this.#candidates(name, { start, end: ready });
		if (hadEnded || !table?.isStream || others.length > 0) return;
		for (const { number, rows: n, isAnswered, tables, start: sent, end } of this.#inserts) {
			const isMeant = tables.length === 1 && tables[0] === table && isAnswered && end < until && (isFromStart || sent > ready);
			if (!isMeant || table.wipes.some((wipe) => wipe.end >= start) || table.wipes.some((wipe) => wipe.end >= end)) continue;
			const count = found.get(number) ?? 0;
			if (count < n) this.#complain(`live query ${id} gave ${count} rows of INSERT ${number} with ${n} rows into table ${table.number}`);
		}
	}

	/** How often a query that begins now can give old rows: as in Proton from the parts and the log after a change, until newer rows are in the parts. */
	#timesOfOld(tables: readonly Table[], start: number): number {
		const last = Math.max(...this.#changes.filter((change) => change.start < start + PATIENCE).map(({ end }) => end));
		const isOver = tables.every(
			(table) =>
				table.shards === 1 &&
				this.#inserts.some((insert) => insert.tables[0] === table && insert.isAnswered && insert.start > last && insert.end < start - 5000),
		);
		return last === Number.NEGATIVE_INFINITY || isOver ? 1 : 2;
	}

	async #kill(): Promise<void> {
		const random = this.#random;
		const ids = [...this.#running.keys()];
		if (ids.length === 0) return;
		const id = random.pick(ids);
		this.#note(id, "is killed");
		await this.#ask(`KILL QUERY WHERE query_id = '${id}'${random.once(2) ? " SYNC" : ""}`);
	}

	async #pause(): Promise<void> {
		const views = this.#views.filter(({ isGone }) => !isGone);
		if (views.length === 0) return;
		const { name } = this.#random.pick(views);
		await this.#ask(`SYSTEM PAUSE MATERIALIZED VIEW ${name}`);
		await sleep(this.#random.below(1000));
		await this.#ask(`SYSTEM RESUME MATERIALIZED VIEW ${name}`);
	}

	async #client(): Promise<void> {
		const random = this.#random;
		while (!this.#isOver) {
			const kind = random.pick([
				"insert",
				"insert",
				"insert",
				"insert",
				"select",
				"select",
				"select",
				"alter",
				"live",
				"kill",
				"tables",
				"views",
				"pause",
			]);
			counts.set(kind, (counts.get(kind) ?? 0) + 1);
			if (kind === "insert") await this.#insert();
			else if (kind === "select") await this.#select();
			else if (kind === "alter") await this.#alter();
			else if (kind === "kill") await this.#kill();
			else if (kind === "tables") await this.#turn.take(() => this.#changeTables());
			else if (kind === "views") await this.#turn.take(() => this.#changeViews());
			else if (kind === "pause") await this.#turn.take(() => this.#pause());
			else if (this.#lives.size < 3) {
				const live = this.#live().finally(() => this.#lives.delete(live));
				this.#lives.add(live);
			}
		}
	}

	/** What is in the tables and views when nobody writes any more. */
	async #checkAll(when: string): Promise<void> {
		// Rows of the log are in the parts then.
		await sleep(3000);
		for (const table of this.#tables.filter(({ isGone }) => !isGone)) {
			const { name } = table.names.at(-1)!;
			const from = table.isStream ? `table(${name})` : name;
			const answer = await this.#ask(countsOf(from));
			if (answer.code !== 0) this.#complain(`${when}: ${name} cannot be read: ${answer.text}`);
			else this.#check(`${when}, table ${table.number}`, answer.text, table, answer, { all: true, whole: true });
		}
		for (const { name, target, source, from, isGone } of this.#views) {
			if (isGone) continue;
			const { code, text } = await this.#ask(`SELECT batch, count(), any(n) FROM table(${target}) GROUP BY batch`);
			if (code !== 0) {
				this.#complain(`${when}: the target of ${name} cannot be read: ${text}`);
				continue;
			}
			const found = new Map(text.split("\n").map((line) => [Number(line.split("\t")[0]), line.split("\t").map(Number)]));
			for (const [batch, [, count, n]] of found) {
				if (count! > n!) this.#complain(`${when}: view ${name} has ${count} rows of INSERT ${batch} with ${n} rows`);
			}
			for (const { number, rows, isAnswered, tables, start } of this.#inserts) {
				if (!isAnswered || start < from || tables.length !== 1 || tables[0] !== source || source.wipes.length > 0) continue;
				const count = found.get(number)?.[1] ?? 0;
				if (count < rows) this.#complain(`${when}: view ${name} has ${count} rows of INSERT ${number} with ${rows} rows`);
			}
		}
	}

	async run(): Promise<void> {
		const { code, text } = await server.query(`CREATE DATABASE ${this.#database}`);
		if (code !== 0) throw new Error(text);
		await this.#create("t1");
		await this.#create("t2");
		const clients = Array.from({ length: Number(options.clients) }, () => this.#client());
		const failure = Promise.all(clients);
		await Promise.race([sleep(Number(options.seconds) * 1000), failure]);
		this.#isOver = true;
		await failure;
		await Promise.all(this.#lives);
		await this.#checkAll("at the end");
		const begin = performance.now();
		if (!(await Promise.race([server.stop().then(() => true), sleep(20_000)]))) {
			this.#complain("the server does not end after 20 s");
			await server.stop("SIGKILL");
		} else if (performance.now() - begin > 10_000) this.#complain(`the server needs ${Math.round(performance.now() - begin)} ms to end`);
		await server.start();
		await this.#checkAll("after a new start");
		await this.#ask(`DROP DATABASE ${this.#database} CASCADE`, { force_drop_big_stream: "1" });
	}
}

process.on("exit", () => {
	if (server.isRunning) process.kill(server.pid!, "SIGKILL");
});
process.on("SIGTERM", () => process.exit(1));

for (const folder of [options.folder!, logs]) rmSync(folder, { recursive: true, force: true });
mkdirSync(logs, { recursive: true });
await server.start();
let rounds = 0;
for (let i = 0; i < Number(options.rounds); i++) {
	const database = `c${options.seed}_${i}`;
	rounds++;
	try {
		await new Round(database, new Random(Number(options.seed) * 1000 + i)).run();
	} catch (error) {
		problems++;
		console.log(`\n-- ${database}: ${(error as Error).stack}`);
		await server.stop("SIGKILL");
		rmSync(options.folder!, { recursive: true, force: true });
		await server.start();
	}
}
await server.stop();
const list = (all: ReadonlyMap<string, number>): string =>
	[...all]
		.sort((a, b) => b[1] - a[1])
		.map(([name, times]) => `${name} ${times}`)
		.join(", ");
console.log(`\n${rounds} rounds with ${statementCount} statements, ${problems} problems\n${list(counts)}\nerrors: ${list(codes)}`);
// Timers of requests that were answered long ago would keep the process.
process.exit(0);
