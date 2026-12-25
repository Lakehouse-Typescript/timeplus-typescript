/**
 * Compares joins of two streams with those of a real Proton: the same rows are inserted in the same order, while all kinds of joins go on.
 * `PROTON_STREAM_URL=… node conformance/streaming-joins.ts [--count=16] [--seed=1] [--steps=25] [--show] [--only=<regex>] [--history]`
 *
 * With `--history` the queries start when all rows are there, and read them again. Two streams are then read at the same time, so that only
 * the sums of the changes of each row are compared, and not joins whose rows depend on what came first.
 *
 * `join_buffered_data_block_size` is not tried: real Proton reads keys from behind the end of a block then, and loses rows.
 * Each round takes two streams with random modes and keys. It asks for all kinds of joins, most of which are refused for most modes, and
 * then for `--more=40` others that are not refused here. `--only` chooses queries by their text. Give a server of your own.
 */
import type { LocalEngine } from "../src/engine.ts";
import { Random } from "./random-queries.ts";
import { compareAnswers, compareScript, flag, type Mode, modes, option, runRounds, sleep, sums } from "./streaming-rounds.ts";
import { OwnServer } from "./streaming-servers.ts";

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

/** A join of random kind with other things around it, which decide as well whether it is refused. */
function anyJoin(random: Random): string {
	const side = (name: string): string =>
		random.pick([
			name,
			name,
			name,
			`changelog(${name}, id) as ${name}`,
			`(select * from ${name} where id % 3 != 1) as ${name}`,
			`(select id, k, concat(t, '!') as t, at from ${name}) as ${name}`,
			`(select id, k, max(t) as t, max(at) as at from ${name} group by id, k emit changelog on update) as ${name}`,
		]);
	const kind = random.pick(["inner", "inner", "left", "left", "right", "full"]);
	const how = random.pick(["", "", "", "latest", "asof", "any"]);
	const keys = random.pick(["l.k = r.k", "l.k = r.k", "l.id = r.id", "l.id = r.id and l.k = r.k", "l.id + 1 = r.id"]);
	const more =
		how === "asof"
			? ` and l.at ${random.pick(["<=", "<", ">=", ">"])} r.at`
			: random.pick(["", "", "", " and l.id < r.id", " and l.t != 'l3'", " and r.id % 2 = 0", " and date_diff_within(3s, l.at, r.at)"]);
	const [columns, end] = random.pick([
		["l.id, l.k, l.t, r.id, r.k, r.t", ""],
		["l.id, l.k, l.t, r.id, r.k, r.t", ""],
		["l.id, l.k, l.t, r.id, r.k, r.t, _tp_delta", " emit changelog"],
		["l.id, r.id, if_null(l.k = r.k, false)", " limit 7"],
		["l.k, count(), max(r.t), sum(r.id)", " group by l.k emit on update"],
		["count(), min(l.t), sum(l.id - r.id)", " emit on update"],
		["r.id, count(), sum(l.id), _tp_delta", " group by r.id emit changelog on update"],
	] as const);
	const filter = random.pick(["", "", "", " where l.id % 2 = 0", " where r.t != 'r2'", " where l.id <= r.id", " where l.k is not null"]);
	const settings = random.pick(["", "", "default_hash_join = 'hybrid'", "default_hash_table = 'hybrid'", "max_block_size = 1"]);
	const text = `select ${columns} from ${side("l")} ${kind} ${how} join ${side("r")} on ${keys}${more}${filter}${end}`.replace("  ", " ");
	// Proton loses the groups that it takes back if they fill a block to its end and only new groups come after them.
	const losesRows = settings.startsWith("max_block_size") && text.includes("emit changelog on update");
	// The groups of a hybrid table come in any order, so that any of them can be the first ones.
	const isChance = settings.startsWith("default_hash_table") && end.includes("limit") && text.includes("group by");
	return settings && !losesRows && !isChance ? `${text} settings ${settings}` : text;
}

/** Those of some queries that this engine takes. Both sides refuse the same joins, which the others show. */
async function takenBy(engine: LocalEngine, creates: readonly string[], queries: readonly string[]): Promise<string[]> {
	const server = await OwnServer.create("joins_that_are_taken", engine);
	for (const sql of creates) await server.run(sql);
	const live = queries.map((sql) => server.start(sql));
	await sleep(500);
	await Promise.all(live.map((query) => query.stop()));
	await new OwnServer(engine, "default").run("drop database joins_that_are_taken cascade");
	return queries.filter((sql) => !server.failures.some((failure) => failure.endsWith(` <- ${sql}`)));
}

const isHistory = flag("history");
/** The rows are the same whatever comes first, if those are left out that have been taken back. */
const isOrdered = (sql: string): boolean => / (latest|asof|any|anti) /.test(sql) && !sql.includes(" full ");
const isFixed = (sql: string, takesBack: boolean): boolean => {
	if (/ limit | on update( settings |$)/.test(sql)) return false;
	const givesChanges = / emit changelog( settings |$)/.test(sql);
	if (sql.includes("changelog(") || sql.includes(" on update) as ")) return givesChanges && / inner join /.test(sql);
	return isOrdered(sql) || (takesBack ? givesChanges && sql.includes(" inner ") : givesChanges || sql.includes(" inner "));
};

async function round(seed: number, engine: LocalEngine): Promise<void> {
	const random = new Random(seed);
	const [first, second] = [modes[seed % 4]!, modes[(seed >> 2) % 4]!];
	const type = random.pick(keyTypes);
	const feeds = [new Feed(random, "l", first, type), new Feed(random, "r", second, type)];
	const only = new RegExp(option("only", ""));
	const takesBack = [first, second].some((mode) => mode === "changelog" || mode === "changelog_kv");
	/** Those that can be compared, from the first row on if the history is asked for. */
	const chosen = (list: readonly string[]): string[] => {
		if (!isHistory) return [...list];
		return list
			.filter((sql) => isFixed(sql, takesBack))
			.map((sql) => `${sql}${sql.includes(" settings ") ? "," : " settings"} seek_to='earliest'`);
	};
	const queries = chosen(queriesOf(random));
	const steps = Array.from({ length: Number(option("steps", "25")) }, (_, i) => random.pick(feeds).next(i * 2)).flat();
	const creates = feeds.map(({ create }) => create);
	const most = Number(option("more", "40"));
	if (most > 0) {
		const others = new Set(chosen(Array.from({ length: most * (isHistory ? 30 : 6) }, () => anyJoin(random))));
		queries.push(...(await takenBy(engine, creates, [...others])).slice(0, most));
	}
	const script = {
		creates,
		queries: queries.filter((sql) => only.test(sql)),
		steps,
		isLate: isHistory,
		pace: isHistory ? 0 : 140,
	};
	await compareScript(engine, `seed ${seed} ${first} ${second} ${type}`, script, (sql, real, own) => {
		const hasDelta = sql.includes("_tp_delta");
		const verdict = compareAnswers(real, own);
		if (!isHistory || verdict.startsWith("same") || real.error !== own.error) return verdict;
		return sums(real.lines, hasDelta) === sums(own.lines, hasDelta) ? "same" : verdict;
	});
}

await runRounds(round, { count: 16, workers: 1 });
