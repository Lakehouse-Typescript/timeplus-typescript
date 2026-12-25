/**
 * Compares aggregations over streams with those of a real Proton: the same rows are inserted in the same order, while queries with all
 * kinds of windows, groups and ways to emit go on.
 * `PROTON_STREAM_URL=… node conformance/streaming-aggregations.ts [--count=8] [--seed=1] [--steps=25] [--show] [--errors] [--only=<regex>]`
 *
 * Each round takes a stream with a random mode, keys and shards. `--only` chooses queries by their text. Give a server of your own: a
 * real Proton ends with a fault when a `low_cardinality(nullable(…))` key is null and only changed groups are asked for, and at times when
 * the hybrid hash table has a single `nullable(string)` key. No such queries are made here.
 */
import { LocalEngine } from "../src/engine.ts";
import { Random } from "./random-queries.ts";
import { type LiveQuery, OwnServer, RealServer, type StreamingServer } from "./streaming-servers.ts";

const option = (name: string, other: string): string =>
	process.argv.find((arg) => arg.startsWith(`--${name}=`))?.slice(name.length + 3) ?? other;
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const modes = ["append", "changelog", "versioned_kv", "changelog_kv"] as const;
type Mode = (typeof modes)[number];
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

/** Makes the inserts. All rows of one insert go to the same shard, so that their order is the same everywhere. */
class Feed {
	readonly #random: Random;
	readonly mode: Mode;
	readonly keyType: string;
	readonly #timeType: string;
	readonly #shards: number;
	#rows: (Row & { readonly shard: number })[] = [];
	#next = 0;
	#now = 0;

	constructor(random: Random, mode: Mode) {
		this.#random = random;
		this.mode = mode;
		this.keyType = random.pick(keyTypes);
		this.#timeType = random.pick(timeTypes);
		this.#shards = mode === "append" || mode === "changelog" ? random.pick([1, 1, 2]) : 1;
	}

	get create(): string {
		const isKeyed = this.mode === "versioned_kv" || this.mode === "changelog_kv";
		return (
			`create stream s (id int32, k ${this.keyType}, v int32, n nullable(int64), f float64, t ${this.#timeType}, place int32)` +
			`${isKeyed ? " primary key id" : ""} settings mode='${this.mode}', shards=${this.#shards}${isKeyed ? "" : ", sharding_expr='weak_hash32(place)'"}`
		);
	}

	#insert(rows: readonly Row[], delta: number, shard: number): string {
		const hasDelta = this.mode === "changelog" || this.mode === "changelog_kv";
		const values = rows.map(
			({ id, key, value, at }) =>
				`(${id}, ${valueOf(this.keyType, key)}, ${value}, ${value % 4 === 0 ? "null" : value}, ${value / 4}, '${at}', ${shard}` +
				`${hasDelta ? `, ${delta}` : ""})`,
		);
		return `insert into s (id, k, v, n, f, t, place${hasDelta ? ", _tp_delta" : ""}) values ${values.join(", ")}`;
	}

	/** Time goes on by some seconds, and some rows come late. */
	#time(): string {
		const random = this.#random;
		const second = Math.max(0, this.#now + random.below(4) - (random.once(8) ? 9 : 1));
		const fraction = this.#timeType.startsWith("datetime64") ? `.${random.pick(["000", "001", "500", "999"])}` : "";
		return new Date(Date.UTC(2024, 0, 1, 0, 0, second)).toISOString().slice(0, 19).replace("T", " ") + fraction;
	}

	next(): string[] {
		const random = this.#random;
		const { mode } = this;
		const isKeyed = mode === "versioned_kv" || mode === "changelog_kv";
		this.#now += random.pick([0, 0, 1, 1, 2, 3, 8]);
		const shard = this.#shards > 1 ? random.below(4) : 0;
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

const aggregates = [
	"count()",
	"count(n)",
	"count_if(v > 3)",
	"sum(v)",
	"sum(n)",
	"sum(f)",
	"avg(v)",
	"min(v)",
	"max(v)",
	"max(n)",
	"min(k)",
	"arg_max(id, v)",
	"arg_min(v, id)",
	"unique_exact(k)",
	"earliest(v)",
	"latest(v)",
	"latest(k)",
	"any(n)",
	"group_array(v)",
	"group_uniq_array(k)",
	"max_k(v, 2)",
	"min_k(v, 2, id)",
	"top_k(k, 1)",
	"median(v)",
	"stddev_pop(v)",
	"unique(id)",
];

/** Aggregate functions that can take rows back. */
const undoable = aggregates.filter((name) => !/^(earliest|latest|top_k|median|unique\()/.test(name));
/** Real Proton gives these in an order by chance for changelogs and in the hybrid hash table. */
const sorted = (name: string): string => (name.startsWith("group_") ? `array_sort(${name})` : name);

const windowOf = (random: Random): string =>
	random.pick([
		"",
		"",
		"",
		"tumble(s, t, 5s)",
		"tumble(s, t, 3s)",
		"hop(s, t, 2s, 6s)",
		"hop(s, t, 3s, 5s)",
		"session(s, t, 3s)",
		"session(s, t, 4s, 9s)",
	]);

/** What a query has behind its groups. */
function emitOf(random: Random, isWindowed: boolean): string {
	const changelog = random.once(4) ? " changelog" : "";
	if (!isWindowed) return random.once(8) ? " emit per event" : ` emit${changelog} on update`;
	return random.pick([
		"",
		"",
		" emit after window close",
		` emit after window close with delay ${1 + random.below(4)}s`,
		` emit${changelog} on update`,
		` emit${changelog} on update`,
	]);
}

function queryOf(random: Random, { mode, keyType }: Feed): string {
	const isChangelog = mode !== "append";
	const window = isChangelog && !random.once(12) ? "" : windowOf(random);
	const usable = isChangelog && !random.once(12) ? undoable : aggregates;
	const keys = random.pick([[], ["k"], ["k"], ["v % 3"], ["k", "v % 2"], ["n"]]);
	const substream = random.once(3) ? random.pick([["k"], ["k"], ["v % 2"], ["k", "v % 3"]]) : [];
	const windowKeys = window ? random.pick([["window_start"], ["window_end"], ["window_start", "window_end"], ["window_start"]]) : [];
	const groups = [...windowKeys, ...keys];
	const wouldCrash = keyType === "nullable(string)" && (groups[0] ?? substream[0]) === "k";
	const isHybrid = random.once(substream.length > 0 ? 12 : 4) && !wouldCrash;
	const names = Array.from({ length: 1 + random.below(3) }, () => random.pick(usable));
	const list = isChangelog || isHybrid ? names.map(sorted) : names;
	const chosen = [...groups, ...substream.filter((key) => !groups.includes(key)), ...new Set(list)];
	const emit = emitOf(random, window !== "");
	const settings: string[] = [];
	if (isHybrid) settings.push("default_hash_table='hybrid'");
	if (random.once(6)) settings.push("optimize_aggregation_emit_on_updates=false");
	return (
		`select ${random.once(6) ? "emit_version(), " : ""}${chosen.join(", ")}${emit.includes("changelog") ? ", _tp_delta" : ""} from ${window || "s"}` +
		`${random.once(5) ? ` where ${random.pick(["v > 0", "n is not null", "id % 3 != 1"])}` : ""}` +
		`${substream.length > 0 ? ` partition by ${substream.join(", ")}` : ""}` +
		`${groups.length > 0 ? ` group by ${groups.join(", ")}` : ""}` +
		`${random.once(8) ? ` having ${list[0]} ${random.pick(["is not null", "!= latest(id)"])}` : ""}` +
		`${emit}${settings.length > 0 ? ` settings ${settings.join(", ")}` : ""}`
	);
}

interface Script {
	readonly create: string;
	readonly queries: readonly string[];
	readonly steps: readonly (readonly string[])[];
}

async function play(server: StreamingServer, script: Script): Promise<{ lines: string[]; error: string | undefined }[]> {
	await server.run(script.create);
	for (const failure of server.failures) console.log(failure);
	const live: { query: LiveQuery; error: () => string | undefined }[] = [];
	for (const sql of script.queries) {
		const query = server.start(sql);
		live.push({ query, error: () => server.failures.find((failure) => failure.endsWith(` <- ${sql}`)) });
	}
	await sleep(3000);
	for (const step of script.steps) {
		for (const sql of step) {
			await server.run(sql);
			await sleep(200);
		}
	}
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
	const mode = modes[Math.max(0, (seed % 6) - 2)]!;
	const feed = new Feed(random, mode);
	const only = new RegExp(option("only", ""));
	const queries = Array.from({ length: Number(option("queries", "40")) }, () => queryOf(random, feed)).filter((sql) => only.test(sql));
	const steps = Array.from({ length: Number(option("steps", "25")) }, () => feed.next());
	const script = { create: feed.create, queries, steps };
	const database = `sa_${process.pid}_${seed}`;
	const admin = new RealServer("default");
	await admin.run(`create database ${database}`);
	const [real, own] = await Promise.all([
		play(new RealServer(database), script),
		OwnServer.create(database, engine).then((server) => play(server, script)),
	]);
	await admin.run(`drop database ${database} cascade`);
	for (const [i, sql] of queries.entries()) {
		const [a, b] = [real[i]!, own[i]!];
		// The text of an error that comes behind rows is not known of real Proton, only its code.
		const isKnown = a.error !== undefined && b.error !== undefined;
		const [wanted, found] = [a, b].map(({ lines, error }) => [...lines, (isKnown && error) || ""].join("\n"));
		const isSame = wanted === found;
		const isOrder = !isSame && [...a.lines].sort().join("\n") === [...b.lines].sort().join("\n");
		// In the hybrid table groups lie by chance.
		if (isOrder && sql.includes("'hybrid'")) {
			counts.same++;
			continue;
		}
		counts[isSame ? (a.error ? "same error" : "same") : isOrder ? "other order" : "different"]++;
		if (isSame && a.error && process.argv.includes("--errors")) console.log(`${a.error} <- ${sql}`);
		if (isSame) continue;
		console.log(`${isOrder ? "OTHER ORDER" : "DIFFERENT"} seed ${seed}: ${sql}`);
		if (!process.argv.includes("--show")) continue;
		console.log(`${feed.create}\n${steps.flat().join("\n")}\nREAL\n${wanted}\nOWN\n${found}\n`);
	}
}

const engine = new LocalEngine();
await engine.start();
const start = Number(option("seed", "1"));
const seeds = Array.from({ length: Number(option("count", "8")) }, (_, i) => start + i);
const workers = Number(option("workers", "4"));
await Promise.all(
	Array.from({ length: workers }, async (_, worker) => {
		for (const [i, seed] of seeds.entries()) if (i % workers === worker) await round(seed, engine);
	}),
);
console.log(counts);
process.exit(0);
