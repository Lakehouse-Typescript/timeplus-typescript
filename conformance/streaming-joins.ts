/**
 * Compares joins of two streams with those of a real Proton: the same rows are inserted in the same order, while all kinds of joins go on.
 * `PROTON_STREAM_URL=… node conformance/streaming-joins.ts [--count=16] [--seed=1] [--steps=25] [--show] [--only=<regex>] [--history]`
 *
 * With `--history` the queries start when all rows are there, and read them again. Two streams are then read at the same time, so that only
 * the sums of the changes of each row are compared, and not joins whose rows depend on what came first.
 *
 * `join_buffered_data_block_size` is not tried: real Proton reads keys from behind the end of a block then, and loses rows.
 * Each round takes two streams with random modes and keys. `--only` chooses queries by their text. Give a server of your own.
 */
import { LocalEngine } from "../src/engine.ts";
import { Random } from "./random-queries.ts";
import { type LiveQuery, OwnServer, RealServer, type StreamingServer } from "./streaming-servers.ts";

const option = (name: string, other: string): string =>
	process.argv.find((arg) => arg.startsWith(`--${name}=`))?.slice(name.length + 3) ?? other;
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const modes = ["append", "changelog", "versioned_kv", "changelog_kv"] as const;
type Mode = (typeof modes)[number];
const keyTypes = ["int32", "string", "nullable(int32)", "low_cardinality(string)", "uint64", "datetime('UTC')"];

const valueOf = (type: string, key: number): string => {
	if (type.startsWith("nullable") && key === 0) return "null";
	if (type.includes("string")) return `'k${key}'`;
	return type.startsWith("datetime") ? `'2024-01-01 00:00:0${key}'` : String(key);
};

interface Row {
	readonly id: number;
	readonly key: number;
	readonly text: string;
	readonly at: number;
}

/** Makes inserts for one of the streams. */
class Feed {
	readonly #random: Random;
	readonly name: string;
	readonly mode: Mode;
	readonly #type: string;
	readonly #primaryKey: string;
	#rows: Row[] = [];
	#next = 0;

	constructor(random: Random, name: string, mode: Mode, type: string) {
		this.#random = random;
		this.name = name;
		this.mode = mode;
		this.#type = type;
		this.#primaryKey = mode === "versioned_kv" && !type.startsWith("nullable") ? random.pick(["id", "id", "(k, id)", "k"]) : "id";
	}

	get create(): string {
		const { name, mode } = this;
		const isKeyed = mode === "versioned_kv" || mode === "changelog_kv";
		return (
			`create stream ${name} (id int32, k ${this.#type}, t string, at datetime('UTC'))` +
			`${isKeyed ? ` primary key ${this.#primaryKey}` : ""} settings mode='${mode}'`
		);
	}

	#insert(rows: readonly Row[], delta: number): string {
		const hasDelta = this.mode === "changelog" || this.mode === "changelog_kv";
		const values = rows.map(
			({ id, key, text, at }) =>
				`(${id}, ${valueOf(this.#type, key)}, '${text}', '2024-01-01 00:00:${String(at).padStart(2, "0")}'${hasDelta ? `, ${delta}` : ""})`,
		);
		return `insert into ${this.name} (id, k, t, at${hasDelta ? ", _tp_delta" : ""}) values ${values.join(", ")}`;
	}

	/** The next inserts, `now` seconds after the first one. */
	next(now: number): string[] {
		const random = this.#random;
		const count = random.pick([1, 1, 2, 3, 5]);
		const { mode } = this;
		const isKeyed = mode === "versioned_kv" || mode === "changelog_kv";
		const added = Array.from({ length: count }, (): Row => {
			this.#next++;
			return {
				id: isKeyed ? random.below(6) : this.#next,
				key: random.below(4),
				text: `${this.name}${this.#next}`,
				at: Math.min(59, Math.max(0, now + random.below(4) - 1)),
			};
		});
		if (mode === "append" || mode === "versioned_kv") return [this.#insert(added, 1)];
		const statements: string[] = [];
		if (mode === "changelog_kv") {
			// One row for a key, which has to be taken back before there is another one.
			const unique = [...new Map(added.map((row) => [row.id, row])).values()];
			const old = this.#rows.filter(({ id }) => unique.some((row) => row.id === id));
			if (old.length > 0) statements.push(this.#insert(old, -1));
			this.#rows = this.#rows.filter((row) => !old.includes(row));
			if (old.length > 0 && random.below(4) === 0) return statements;
			this.#rows.push(...unique);
			return [...statements, this.#insert(unique, 1)];
		}
		if (this.#rows.length > 0 && random.below(3) === 0) {
			const old = this.#rows.splice(random.below(this.#rows.length), 1 + random.below(2));
			statements.push(this.#insert(old, -1));
			if (random.below(2) === 0) return statements;
		}
		this.#rows.push(...added);
		return [...statements, this.#insert(added, 1)];
	}
}

const kinds = ["inner", "left", "right", "full"];
const strictness = ["", "latest", "asof", "any", "anti", "semi"];

function queriesOf(random: Random): string[] {
	const queries: string[] = [];
	const add = (join: string, on: string, { suffix = "", settings = "", delta = false } = {}): void => {
		const columns = on.startsWith("using") ? "id, k, l.t, r.t" : "l.id, l.k, l.t, r.id, r.k, r.t";
		const all = [...(random.below(4) === 0 ? ["default_hash_join='hybrid'"] : []), ...(settings ? [settings] : [])];
		queries.push(
			`select ${columns}${delta ? ", _tp_delta" : ""} from l ${join} join r ${on}${suffix}${all.length > 0 ? ` settings ${all.join(", ")}` : ""}`,
		);
	};
	for (const kind of kinds) {
		for (const how of strictness) {
			const on = how === "asof" ? random.pick(["l.at <= r.at", "l.at >= r.at", "l.at < r.at", "l.at > r.at"]) : "";
			const keys = random.pick(["l.k = r.k", "l.k = r.k", "l.id = r.id", "l.k = r.k and l.id = r.id"]);
			const settings = how === "asof" ? random.pick(["", "keep_versions=2", "keep_versions=100"]) : "";
			add(`${kind} ${how}`, `on ${keys}${on ? ` and ${on}` : ""}`, { settings });
		}
		for (const on of ["on l.k = r.k", "on l.id = r.id", "using (k)"]) add(kind, on, { suffix: " emit changelog", delta: true });
		add(`${kind} latest`, "on l.k = r.k", { suffix: " emit changelog", delta: true });
		add(kind, "using (k)");
		const [from, to] = [random.below(8) - 6, random.below(5)];
		add(kind, `on l.k = r.k and date_diff_within(${1 + random.below(5)}s, l.at, r.at)`);
		add(kind, `on l.k = r.k and date_diff('second', l.at, r.at) between ${from} and ${to}`);
		if (kind !== "full") add(`${kind} latest`, "using (k, id)");
		add(kind, "on l.k = r.k and date_diff_within(1s, l.at, r.at)", { settings: "keep_range_join_max_buckets=2" });
		add(kind, `on date_diff('second', l.at, r.at) between ${from} and ${to}`);
	}
	for (const kind of ["inner", "left"]) add(kind, "on l.k = r.k", { settings: "max_joined_block_size_rows=3" });
	return queries;
}

interface Script {
	readonly creates: readonly string[];
	readonly queries: readonly string[];
	readonly steps: readonly (readonly string[])[];
}

const isHistory = process.argv.includes("--history");
/** The rows are the same whatever comes first, if those are left out that have been taken back. */
const isOrdered = (sql: string): boolean => / (latest|asof|any|anti) /.test(sql) && !sql.includes(" full ");
const isFixed = (sql: string, takesBack: boolean): boolean =>
	isOrdered(sql) || (takesBack ? / inner .* emit changelog/.test(sql) : sql.includes(" emit changelog") || sql.includes(" inner "));

/** How often each row is there in the end. */
function sums(lines: readonly string[], hasDelta: boolean): string {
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

async function play(server: StreamingServer, script: Script): Promise<{ lines: string[]; error: string | undefined }[]> {
	for (const sql of script.creates) await server.run(sql);
	if (server.failures.length > 0) throw new Error(server.failures[0]);
	const insert = async (): Promise<void> => {
		for (const sql of script.steps.flat()) {
			await server.run(sql);
			await sleep(isHistory ? 0 : 140);
		}
	};
	if (isHistory) {
		await insert();
		await sleep(4000);
	}
	const live: { query: LiveQuery; error: () => string | undefined }[] = [];
	for (const sql of script.queries) {
		const query = server.start(sql);
		live.push({ query, error: () => server.failures.find((failure) => failure.endsWith(` <- ${sql}`)) });
	}
	await sleep(3000);
	if (!isHistory) await insert();
	await sleep(1500);
	const results = live.map(({ query, error }) => ({
		lines: query.lines,
		error: error()
			?.replace(" (version 3.0.33)", "")
			.replace(/ <- .*$/s, ""),
	}));
	await Promise.all(live.map(({ query }) => query.stop()));
	return results;
}

const counts = { same: 0, "same error": 0, "other order": 0, different: 0 };

async function round(seed: number, engine: LocalEngine): Promise<void> {
	const random = new Random(seed);
	const [first, second] = [modes[seed % 4]!, modes[(seed >> 2) % 4]!];
	const type = random.pick(keyTypes);
	const feeds = [new Feed(random, "l", first, type), new Feed(random, "r", second, type)];
	const only = new RegExp(option("only", ""));
	let queries = queriesOf(random);
	if (isHistory) {
		const takesBack = [first, second].some((mode) => mode === "changelog" || mode === "changelog_kv");
		queries = queries
			.filter((sql) => isFixed(sql, takesBack))
			.map((sql) => `${sql}${sql.includes(" settings ") ? "," : " settings"} seek_to='earliest'`);
	}
	queries = queries.filter((sql) => only.test(sql));
	const steps = Array.from({ length: Number(option("steps", "25")) }, (_, i) => random.pick(feeds).next(i * 2));
	const script = { creates: feeds.map(({ create }) => create), queries, steps };
	const database = `sj_${process.pid}_${seed}`;
	const admin = new RealServer("default");
	await admin.run(`create database ${database}`);
	const [real, own] = await Promise.all([
		play(new RealServer(database), script),
		OwnServer.create(database, engine).then((server) => play(server, script)),
	]);
	await admin.run(`drop database ${database} cascade`);
	for (const [i, sql] of queries.entries()) {
		const [a, b] = [real[i]!, own[i]!];
		const [wanted, found] = [a, b].map(({ lines, error }) => [...lines, error ?? ""].join("\n"));
		const hasDelta = sql.includes("_tp_delta");
		const isSame = wanted === found || (isHistory && a.error === b.error && sums(a.lines, hasDelta) === sums(b.lines, hasDelta));
		const isOrder = !isSame && [...a.lines].sort().join("\n") === [...b.lines].sort().join("\n") && a.error === b.error;
		counts[isSame ? (a.error ? "same error" : "same") : isOrder ? "other order" : "different"]++;
		if (isSame) continue;
		console.log(`${isOrder ? "OTHER ORDER" : "DIFFERENT"} seed ${seed} ${first} ${second} ${type}: ${sql}`);
		if (!process.argv.includes("--show")) continue;
		console.log(`${steps.flat().join("\n")}\nREAL\n${wanted}\nOWN\n${found}\n`);
	}
}

const engine = new LocalEngine();
const start = Number(option("seed", "1"));
const seeds = Array.from({ length: Number(option("count", "16")) }, (_, i) => start + i);
for (const seed of seeds) await round(seed, engine);
console.log(counts);
process.exit(0);
