/**
 * Compares aggregations over streams with those of a real Proton: the same rows are inserted in the same order, while queries with all
 * kinds of windows, groups and ways to emit go on.
 * `PROTON_STREAM_URL=… node conformance/streaming-aggregations.ts [--count=8] [--seed=1] [--steps=25] [--show] [--errors] [--only=<regex>]`
 *
 * Each round takes a stream with a random mode, keys and shards. `--only` chooses queries by their text. Give a server of your own: a
 * real Proton ends with a fault when a `low_cardinality(nullable(…))` key is null and only changed groups are asked for, and at times when
 * the hybrid hash table has a single `nullable(string)` key. No such queries are made here.
 */
import type { LocalEngine } from "../src/engine.ts";
import { Random } from "./random-queries.ts";
import { compareAnswers, compareScript, Feed, modes, option, runRounds } from "./streaming-rounds.ts";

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

async function round(seed: number, engine: LocalEngine): Promise<void> {
	const random = new Random(seed);
	const mode = modes[Math.max(0, (seed % 6) - 2)]!;
	const feed = new Feed(random, mode);
	const only = new RegExp(option("only", ""));
	const queries = Array.from({ length: Number(option("queries", "40")) }, () => queryOf(random, feed)).filter((sql) => only.test(sql));
	const steps = Array.from({ length: Number(option("steps", "25")) }, () => feed.next()).flat();
	await compareScript(engine, `seed ${seed}`, { creates: [feed.create], queries, steps, pace: 200 }, (sql, real, own) => {
		const verdict = compareAnswers(real, own);
		// In the hybrid table groups lie by chance.
		const isChance = sql.includes("'hybrid'") || (feed.shards > 1 && sql.includes(" partition by "));
		return verdict === "other order" && isChance ? "same" : verdict;
	});
}

await runRounds(round, { count: 8, workers: 4 });
