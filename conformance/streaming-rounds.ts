/** Live queries on a real Proton and here, while the same rows are inserted in the same order: what all comparisons of streams have in common. */
import { LocalEngine } from "../src/engine.ts";
import type { Random } from "./random-queries.ts";
import { type LiveQuery, OwnServer, RealServer, type StreamingServer } from "./streaming-servers.ts";

/** The value of `--name=…`. */
export const option = (name: string, other: string): string =>
	process.argv.find((arg) => arg.startsWith(`--${name}=`))?.slice(name.length + 3) ?? other;
export const flag = (name: string): boolean => process.argv.includes(`--${name}`);
export const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export const modes = ["append", "changelog", "versioned_kv", "changelog_kv"] as const;
export type Mode = (typeof modes)[number];

export interface Script {
	/** What has to be there before the queries start. */
	readonly creates: readonly string[];
	readonly queries: readonly string[];
	/** Statements that run one after another, and pauses in milliseconds. */
	readonly steps: readonly (string | number)[];
	/** Queries that end by themselves. They run when all rows are there. */
	readonly finals?: readonly string[];
	/** The queries start when all rows are there. */
	readonly isLate?: boolean;
	/** Milliseconds between two statements. */
	readonly pace: number;
}

export interface Answer {
	readonly lines: readonly string[];
	readonly error: string | undefined;
}

async function play(server: StreamingServer, script: Script): Promise<Answer[]> {
	const { pace } = script;
	const errorOf = (sql: string): string | undefined =>
		server.failures
			.find((failure) => failure.endsWith(` <- ${sql}`))
			?.replace(" (version 3.0.33)", "")
			.replace(/ <- .*$/s, "");
	const answers: Answer[] = [];
	const ask = async (sql: string): Promise<void> => {
		answers.push({ lines: (await server.run(sql)).split("\n"), error: errorOf(sql) });
	};
	for (const sql of script.creates) await ask(sql);
	const insert = async (): Promise<void> => {
		for (const step of script.steps) {
			if (typeof step === "string") await server.run(step);
			await sleep(typeof step === "string" ? pace : step);
		}
	};
	if (script.isLate) {
		await insert();
		await sleep(4000);
	}
	const live: LiveQuery[] = script.queries.map((sql) => server.start(sql));
	await sleep(3000);
	if (!script.isLate) await insert();
	await sleep(1300 + pace);
	answers.push(...live.map(({ lines }, i) => ({ lines, error: errorOf(script.queries[i]!) })));
	await Promise.all(live.map((query) => query.stop()));
	for (const sql of script.finals ?? []) await ask(sql);
	return answers;
}

export type Verdict = "same" | "same error" | "other order" | "different";

const inOrder = (lines: readonly string[]): string => [...lines].sort().join("\n");

export function compareAnswers(real: Answer, own: Answer): Verdict {
	// The text of an error that comes behind rows is not known of real Proton, only its code.
	const isKnown = real.error !== undefined && own.error !== undefined;
	const [wanted, found] = [real, own].map(({ lines, error }) => [...lines, (isKnown && error) || ""].join("\n"));
	if (wanted === found) return real.error ? "same error" : "same";
	return inOrder(real.lines) === inOrder(own.lines) && (!isKnown || real.error === own.error) ? "other order" : "different";
}

/** How often each row is there in the end, when those are taken away that have `-1` in their last column. */
export function sums(lines: readonly string[], hasDelta: boolean): string {
	const counts = new Map<string, number>();
	for (const line of lines) {
		const cut = hasDelta ? line.lastIndexOf("\t") : line.length;
		const row = line.slice(0, cut);
		counts.set(row, (counts.get(row) ?? 0) + (hasDelta ? Number(line.slice(cut + 1)) : 1));
	}
	return Array.from(counts, ([row, count]) => `${count} × ${row}`)
		.filter((text) => !text.startsWith("0 "))
		.sort()
		.join("\n");
}

const counts = { same: 0, "same error": 0, "same when slower": 0, "other order": 0, different: 0 };

async function playBoth(engine: LocalEngine, database: string, script: Script): Promise<[Answer, Answer][]> {
	const admin = new RealServer("default");
	await admin.run(`create database ${database}`);
	const [real, own] = await Promise.all([
		play(new RealServer(database), script),
		OwnServer.create(database, engine).then((server) => play(server, script)),
	]);
	await admin.run(`drop database ${database} cascade`);
	await new OwnServer(engine, "default").run(`drop database ${database} cascade`);
	return real.map((answer, i) => [answer, own[i]!]);
}

/**
 * Runs a script and tells what differs. On a busy machine two inserts can come together, so that queries that differ run a second time with
 * longer pauses, and only what differs again counts.
 */
export async function compareScript(
	engine: LocalEngine,
	title: string,
	script: Script,
	compare: (sql: string, real: Answer, own: Answer) => Verdict = (_sql, real, own) => compareAnswers(real, own),
): Promise<void> {
	const database = `sr_${process.pid}_${title.replace(/\W+/g, "_")}`;
	const isSame = (verdict: Verdict): boolean => verdict.startsWith("same");
	const judge = async (part: Script, name: string) => {
		const answers = await playBoth(engine, name, part);
		return [...part.creates, ...part.queries, ...(part.finals ?? [])].map((sql, i) => {
			const [real, own] = answers[i]!;
			return { sql, real, own, verdict: compare(sql, real, own) };
		});
	};
	const first = await judge(script, database);
	const wrong = new Set(first.filter(({ verdict }) => !isSame(verdict)).map(({ sql }) => sql));
	for (const { sql, real, verdict } of first) {
		// What makes the streams does not count as a query, only what comes after them.
		if (!isSame(verdict) || script.creates.includes(sql)) continue;
		counts[verdict]++;
		if (real.error && flag("errors")) console.log(`${real.error} <- ${sql}`);
	}
	if (wrong.size === 0) return;
	const again = {
		...script,
		queries: script.queries.filter((sql) => wrong.has(sql)),
		finals: script.finals?.filter((sql) => wrong.has(sql)),
		pace: script.pace * 4,
	};
	for (const { sql, real, own, verdict } of await judge(again, `${database}_again`)) {
		if (!wrong.has(sql)) continue;
		counts[isSame(verdict) ? "same when slower" : verdict]++;
		if (isSame(verdict)) continue;
		console.log(`${verdict.toUpperCase()} ${title}: ${sql}`);
		if (!flag("show")) continue;
		const [wanted, found] = [real, own].map(({ lines, error }) => [...lines, error ?? ""].join("\n"));
		console.log(`${script.creates.join("\n")}\n${script.steps.join("\n")}\nREAL\n${wanted}\nOWN\n${found}\n`);
	}
}

/** Runs a round for each seed, some at the same time, prints how many queries were the same, and ends the program. */
export async function runRounds(
	round: (seed: number, engine: LocalEngine) => Promise<void>,
	{ count, workers }: { readonly count: number; readonly workers: number },
): Promise<never> {
	const engine = new LocalEngine();
	await engine.start();
	const start = Number(option("seed", "1"));
	const seeds = Array.from({ length: Number(option("count", String(count))) }, (_, i) => start + i);
	const most = Number(option("workers", String(workers)));
	await Promise.all(
		Array.from({ length: most }, async (_, worker) => {
			for (const [i, seed] of seeds.entries()) if (i % most === worker) await round(seed, engine);
		}),
	);
	console.log(counts);
	process.exit(0);
}

const keyTypes = [
	"string",
	"int32",
	"nullable(int32)",
	"low_cardinality(string)",
	"nullable(string)",
	"uint64",
	"date",
	"tuple(int8, string)",
];
const timeTypes = ["datetime('UTC')", "datetime64(3, 'UTC')", "datetime('America/New_York')"];

const valueOf = (type: string, key: number): string => {
	if (type.startsWith("nullable") && key === 0) return "null";
	if (type.startsWith("tuple")) return `(${key}, 'k${key}')`;
	if (type.includes("string")) return `'k${key}'`;
	return type === "date" ? `'2024-01-0${key + 1}'` : String(key);
};

interface Row {
	readonly id: number;
	readonly key: number;
	readonly value: number;
	readonly at: string;
}

export interface FeedOptions {
	readonly name?: string;
	readonly keyType?: string;
	readonly timeType?: string;
}

/** Makes a stream and inserts for it. All rows of one insert go to the same shard, so that their order is the same everywhere. */
export class Feed {
	readonly #random: Random;
	readonly name: string;
	readonly mode: Mode;
	readonly keyType: string;
	readonly timeType: string;
	/** With more than one, substreams are spread over threads, and it is chance which ones are first in an answer. */
	readonly shards: number;
	#rows: (Row & { readonly shard: number })[] = [];
	#next = 0;
	#now = 0;

	constructor(random: Random, mode: Mode, { name = "s", keyType, timeType }: FeedOptions = {}) {
		this.#random = random;
		this.name = name;
		this.mode = mode;
		this.keyType = keyType ?? random.pick(keyTypes);
		this.timeType = timeType ?? random.pick(timeTypes);
		this.shards = this.isKeyed ? 1 : random.pick([1, 1, 2]);
	}

	get isKeyed(): boolean {
		return this.mode === "versioned_kv" || this.mode === "changelog_kv";
	}

	get create(): string {
		const { name, mode, isKeyed } = this;
		return (
			`create stream ${name} (id int32, k ${this.keyType}, v int32, n nullable(int64), f float64, t ${this.timeType}, place int32)` +
			`${isKeyed ? " primary key id" : ""} settings mode='${mode}', shards=${this.shards}${isKeyed ? "" : ", sharding_expr='weak_hash32(place)'"}`
		);
	}

	#insert(rows: readonly Row[], delta: number, shard: number): string {
		const hasDelta = this.mode === "changelog" || this.mode === "changelog_kv";
		const values = rows.map(
			({ id, key, value, at }) =>
				`(${id}, ${valueOf(this.keyType, key)}, ${value}, ${value % 4 === 0 ? "null" : value}, ${value / 4}, '${at}', ${shard}` +
				`${hasDelta ? `, ${delta}` : ""})`,
		);
		return `insert into ${this.name} (id, k, v, n, f, t, place${hasDelta ? ", _tp_delta" : ""}) values ${values.join(", ")}`;
	}

	/** Time goes on by some seconds, and some rows come late. */
	#time(): string {
		const random = this.#random;
		const second = Math.max(0, this.#now + random.below(4) - (random.once(8) ? 9 : 1));
		const fraction = this.timeType.startsWith("datetime64") ? `.${random.pick(["000", "001", "500", "999"])}` : "";
		return new Date(Date.UTC(2024, 0, 1, 0, 0, second)).toISOString().slice(0, 19).replace("T", " ") + fraction;
	}

	next(): string[] {
		const random = this.#random;
		const { mode, isKeyed } = this;
		this.#now += random.pick([0, 0, 1, 1, 2, 3, 8]);
		const shard = this.shards > 1 ? random.below(4) : 0;
		const added = Array.from({ length: random.pick([1, 1, 2, 3, 6]) }, () => {
			this.#next++;
			return {
				id: isKeyed ? random.below(6) : this.#next,
				key: random.below(4),
				value: random.below(20) - 5,
				at: this.#time(),
				shard,
			};
		});
		if (mode === "append" || mode === "versioned_kv") return [this.#insert(added, 1, shard)];
		const statements: string[] = [];
		if (mode === "changelog_kv") {
			// One row for a key, which has to be taken back before there is another one.
			const unique = [...new Map(added.map((row) => [row.id, row])).values()];
			const old = this.#rows.filter(({ id }) => unique.some((row) => row.id === id));
			if (old.length > 0) statements.push(this.#insert(old, -1, shard));
			this.#rows = this.#rows.filter((row) => !old.includes(row));
			if (old.length > 0 && random.once(4)) return statements;
			this.#rows.push(...unique);
			return [...statements, this.#insert(unique, 1, shard)];
		}
		const same = this.#rows.filter((row) => row.shard === shard);
		if (same.length > 0 && random.once(3)) {
			const old = same.slice(random.below(same.length)).slice(0, 1 + random.below(2));
			this.#rows = this.#rows.filter((row) => !old.includes(row));
			statements.push(this.#insert(old, -1, shard));
			if (random.once(2)) return statements;
		}
		this.#rows.push(...added);
		return [...statements, this.#insert(added, 1, shard)];
	}
}
