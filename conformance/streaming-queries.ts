/**
 * Compares queries over streams that are made of several parts with those of a real Proton: queries of queries, substreams, changelogs made of
 * streams, joins of windows, views that keep their rows, and answers that wait for some time.
 * `PROTON_STREAM_URL=… node conformance/streaming-queries.ts [--count=8] [--seed=1] [--steps=25] [--show] [--errors] [--only=<regex>]`
 *
 * Each round takes two streams, and in one of four the rows come with long pauses, for answers that are due at a time and not at a row.
 * `--only` chooses queries by their text. Give a server of your own.
 */
import type { LocalEngine } from "../src/engine.ts";
import { Random } from "./random-queries.ts";
import { type Answer, compareAnswers, compareScript, Feed, modes, option, runRounds } from "./streaming-rounds.ts";

const windows = ["tumble(#, 2s)", "tumble(#, 5s)", "hop(#, 2s, 4s)", "hop(#, 3s, 5s)", "session(#, 3s)", "session(#, 4s, 9s)"];
/** A window over the time `time` of a stream or query. */
const windowOver = (random: Random, source: string, time: string): string => random.pick(windows).replace("#", `${source}, ${time}`);

/** Numbers computed of rows with `v` and `id`. All of them can take rows back. */
const numbers = ["count()", "sum(v)", "avg(v)", "min(v)", "max(v)", "count_if(v > 3)", "arg_max(id, v)", "unique_exact(v)"];
const ofAppend = [...numbers, "latest(v)", "earliest(v)", "group_array(v)", "latest(id)"];

/** The rows of a stream, as they are or changed on the way. `keepsDelta` says whether some take others back. */
function sourceOf(random: Random, { name, mode, isKeyed }: Feed): { readonly sql: string; readonly takesBack: boolean } {
	const takesBack = mode !== "append";
	if (random.once(2)) return { sql: name, takesBack };
	if (isKeyed || takesBack) {
		const changes = mode === "versioned_kv" ? [`changelog(${name})`] : [];
		// The other modes have a column of that name.
		const all = mode === "versioned_kv" ? "*, _tp_delta" : "*";
		return {
			sql: random.pick([...changes, `(select ${all} from ${name})`, `(select ${all} from ${name} where v > 0)`, `rowify(${name})`]),
			takesBack,
		};
	}
	if (random.once(2)) {
		const by = random.pick(["id", "k", "k, t, true", "v, t, true", "k, id, false", "(id % 4)", "k, v"]);
		return { sql: `changelog(${name}, ${by})`, takesBack: true };
	}
	const sql = random.pick([
		`(select id, k, v, n, f, t from ${name} where v > 0)`,
		`(select id, k, v + 1 as v, n, f, t from ${name})`,
		`dedup(${name}, k)`,
		`dedup(${name}, k, v)`,
		`dedup(${name}, v, 100s, 3)`,
		`rowify(${name})`,
		`(select * from ${name} limit 2 by k, v)`,
	]);
	return { sql, takesBack: false };
}

const whereOf = (random: Random): string =>
	random.once(4) ? ` where ${random.pick(["v > 0", "n is not null", "id % 3 != 1", "v != 2"])}` : "";

/** Rows without groups: limits, distinct rows and functions that remember the rows before. */
function rowsOf(random: Random, feed: Feed): string {
	const { sql, takesBack } = sourceOf(random, feed);
	const delta = takesBack && !random.once(12) ? ", _tp_delta" : "";
	const emit = delta && !sql.startsWith("changelog") && random.once(4) ? " emit changelog" : "";
	const where = whereOf(random);
	if (random.once(3)) {
		const remembering = random.pick([
			"lag(v)",
			"lag(v, 2)",
			"lag(v, 1, 100)",
			"lags(v, 1, 3)",
			"lag(k)",
			"lag(n, 1, 7)",
			"v - lag(v)",
			"latest(v)",
			"row_number()",
			"running_difference(v)",
			"lag(lag(v))",
		]);
		const partition = random.pick(["", " partition by k", " partition by k", " partition by v % 2", " partition by k, v % 3"]);
		if (partition && random.once(12)) return `select id, k, v${delta}, ${remembering} over (${partition.trim()}) as x from ${sql}${where}`;
		return `select id, k, v${delta}, ${remembering} as x from ${sql}${where}${partition}`;
	}
	if (random.once(delta ? 20 : 4)) return `select distinct ${random.pick(["k", "v % 3", "k, v % 2", "n"])} from ${sql}${where}`;
	const limit = random.pick([
		" limit 1 by k",
		" limit 2 by k",
		" limit 1 offset 1 by k",
		" limit 3 by v % 3",
		" limit 2 by k, v % 2 limit 9",
		" limit 7",
		" limit 5 offset 3",
		"",
	]);
	return `select id, k, v${delta} from ${sql}${where}${limit}${emit}`;
}

/** Groups of the rows of a stream, with a name for each column, for queries around it. */
function groupsOf(
	random: Random,
	feed: Feed,
	perEvent = true,
): { readonly sql: string; readonly isWindowed: boolean; readonly changes: boolean } {
	const isWindowed = feed.mode === "append" && !random.once(3);
	const { sql, takesBack } = isWindowed ? { sql: feed.name, takesBack: false } : sourceOf(random, feed);
	const usable = takesBack ? numbers : ofAppend;
	const [a, b] = [random.pick(numbers), random.pick(usable)];
	const substream = random.once(5);
	if (isWindowed) {
		const from = windowOver(random, feed.name, "t");
		const delayed = from.startsWith("session") ? "" : " emit after window close with delay 1s";
		const emit = random.pick(["", "", delayed, " emit on update", " emit changelog on update"]);
		return {
			sql:
				`select window_start as ws, window_end as we, k, ${a} as a, ${b} as b${emit.includes("changelog") ? ", _tp_delta" : ""} from ${from}${whereOf(random)}` +
				`${substream ? " partition by k group by window_start, window_end" : " group by window_start, window_end, k"}${emit}`,
			isWindowed,
			changes: emit.includes("changelog"),
		};
	}
	const emit = random.pick([
		" emit on update",
		" emit on update",
		" emit changelog on update",
		perEvent ? " emit per event" : " emit on update",
	]);
	return {
		sql:
			`select k, ${a} as a, ${b} as b${emit.includes("changelog") ? ", _tp_delta" : ""} from ${sql}${whereOf(random)}` +
			`${substream ? " partition by k" : " group by k"}${emit}`,
		isWindowed,
		changes: emit.includes("changelog"),
	};
}

/** A query around the groups of another one. */
function nestedOf(random: Random, feed: Feed): string {
	const inner = groupsOf(random, feed);
	// A window can only be over a query that has a name.
	// Substreams end their windows in no certain order, and so it is chance which rows come too late for another window.
	const isOverWindow = inner.isWindowed && !random.once(3) && !inner.sql.includes(" partition by ");
	const isNamed = isOverWindow || random.once(2);
	const from = isNamed ? "x" : `(${inner.sql})`;
	const start = isNamed ? `with x as (${inner.sql}) ` : "";
	const outer = random.pick(["count()", "sum(a)", "max(a)", "min(a)", "avg(a)", "count_if(a > 2)"]);
	// Groups that change are taken back, and then the order of an array is the one of a hash table that depends on addresses in memory.
	const all = inner.isWindowed ? "group_array(a)" : "array_sort(group_array(a))";
	// The rows of several substreams come in no certain order.
	const isSorted = !inner.changes && !inner.sql.includes(" partition by ");
	const second = random.pick(["sum(a)", "max(a)", "count()", ...(isSorted ? ["latest(b)", "earliest(a)", all] : [])]);
	const time = random.pick(["ws", "we"]);
	const choices = [
		`select k, a, b from ${from} where a > 1`,
		`select k, a, b from ${from} limit 2 by k`,
		`select ${outer}, ${second} from ${from} emit on update`,
		`select k, ${outer}, ${second} from ${from} group by k emit on update`,
		`select k, ${outer}, ${second} from ${from} partition by k emit on update`,
		`select k, ${outer}, _tp_delta from ${from} group by k emit changelog on update`,
		`select k, a, lag(a) from ${from} partition by k`,
		`select distinct k from ${from}`,
	];
	if (inner.isWindowed) choices.push(`select ws, ${outer}, ${second} from ${from} group by ws emit on update`);
	if (inner.isWindowed && isSorted) choices.push(`select ws, k, a, b from ${from} limit 1 by ws`);
	if (isOverWindow) {
		const window = random.pick(["tumble(#, 6s)", "tumble(#, 10s)", "hop(#, 5s, 10s)", "session(#, 4s)"]).replace("#", `${from}, ${time}`);
		const delayed = window.startsWith("session") ? "" : " emit after window close with delay 2s";
		const emit = random.pick(["", "", delayed, " emit on update"]);
		return `${start}${random.pick([
			`select window_start, window_end, ${outer}, ${second} from ${window} group by window_start, window_end${emit}`,
			`select window_start, k, ${outer}, ${second} from ${window} group by window_start, k${emit}`,
			`select window_start, k, ${outer} from ${window} partition by k group by window_start${emit}`,
		])}`;
	}
	return start + random.pick(choices);
}

/** Joins of two streams, of what is computed of them, and with a table. */
function joinOf(random: Random, left: Feed, right: Feed): string {
	const kind = random.pick(["join", "join", "left join", "left join", "right join", "full join", "latest join", "left latest join"]);
	const [l, r] = [left.name, right.name];
	const sums = (feed: Feed, name: string): string => {
		const aggregate = random.pick(numbers);
		return `${name} as (select window_start as ws, k, ${aggregate} as a from tumble(${feed.name}, t, 3s) group by window_start, k)`;
	};
	const totals = (feed: Feed, name: string): string =>
		`${name} as (select k, ${random.pick(numbers)} as a, _tp_delta from ${feed.name} group by k emit changelog on update)`;
	const table = random.pick([`table(${r})`, `(select k, max(v) as v from table(${r}) group by k)`, "table(d)"]);
	const byTable = random.pick(["join", "left join", "any join", "left any join"]);
	const ofRows = [
		`select x.id, x.k, y.v from ${l} as x ${byTable} ${table} as y on x.k = y.k`,
		`select x.k, count(), sum(y.v) from ${l} as x ${byTable} ${table} as y on x.k = y.k group by x.k emit on update`,
		`select x.k, count(), sum(y.v) from ${l} as x ${kind} ${r} as y on x.k = y.k and date_diff_within(3s, x.t, y.t) group by x.k emit on update`,
		`select x.id, y.id, x.k from ${l} as x ${kind} ${r} as y on x.k = y.k where x.v > y.v limit 3 by x.k`,
		`select x.id, x.k, lag(y.v) from ${l} as x ${kind} ${r} as y on x.k = y.k and x.id = y.id partition by x.k`,
		`with ${totals(left, "x")}, ${totals(right, "y")} select x.k, x.a, y.a from x ${kind} y on x.k = y.k`,
		`with ${totals(left, "x")}, ${totals(right, "y")} select count(), sum(x.a), max(y.a) from x join y on x.k = y.k emit on update`,
		`with ${totals(left, "x")} select x.k, x.a, y.v, _tp_delta from x ${byTable} table(d) as y on x.k = y.k emit changelog`,
	];
	if (left.mode !== "append") return random.pick(ofRows);
	const ofWindows = [
		`with x as (select x.t as t, x.k as k, y.v as w from ${l} as x ${byTable} table(d) as y on x.k = y.k) select window_start, k, count(), sum(w) from tumble(x, t, 3s) group by window_start, k`,
		`with ${sums(left, "x")} select x.ws, x.k, x.a, y.id from x ${kind} ${r} as y on x.k = y.k`,
		`with ${sums(left, "x")} select x.ws, x.k, x.a, y.v from x ${byTable} table(d) as y on x.k = y.k`,
	];
	if (right.mode === "append") {
		const both = `with ${sums(left, "x")}, ${sums(right, "y")}`;
		ofWindows.push(
			`${both} select x.ws, x.k, x.a, y.a from x ${kind} y on x.ws = y.ws and x.k = y.k`,
			`${both} select x.ws, x.k, x.a, y.a from x ${kind} y on x.ws = y.ws and x.k = y.k`,
			`${both} select x.k, sum(x.a), count(y.a) from x join y on x.k = y.k and x.ws = y.ws group by x.k emit on update`,
		);
	}
	return random.pick(random.once(3) ? ofRows : ofWindows);
}

/** Answers that come when time goes by without rows. */
function timedOf(random: Random, feed: Feed): string {
	const { sql, takesBack } = sourceOf(random, feed);
	const usable = takesBack ? numbers : ofAppend;
	const list = `${random.pick(usable)}, ${random.pick(usable)}`;
	const substream = random.once(5);
	const kind = random.below(4);
	// Sessions with keys of this type write into foreign memory in real Proton, which crashes sometimes.
	if (kind === 0 && feed.mode === "append" && feed.keyType !== "nullable(string)") {
		const session = random.pick([
			"after key expire identified by t with maxspan 2s and timeout 2s",
			"after key expire identified by t with only maxspan 1s and timeout 2s",
			"after key expire with maxspan 1s and timeout 1s",
			"after session close identified by (t, true, b) with maxspan 2s and timeout 2s",
			"after session close identified by (t, a, b) with maxspan 2s and timeout 2s",
			"after session close identified by (t, a, false) with maxspan 1s and timeout 1s",
		]);
		const start = random.pick(["v > 2", "v > 7", "id % 5 = 0"]);
		return `with x as (select id, k, v, t, ${start} as a, v < 0 as b from ${feed.name}) select k, ${list} from x group by k emit ${session}`;
	}
	if (kind === 1 && feed.mode === "append") {
		const emit = random.pick([
			"after window close and timeout 1s",
			"after window close with delay 2s and timeout 1s",
			"timeout 1s",
			"on update with delay 1s and timeout 1s",
			"periodic 1s",
			// With two shards it is chance whose timer is first, and with it whether a window has ended before a late row comes.
			...(feed.shards === 1
				? ["on update with batch 1s", "changelog on update with batch 1s", "on update with batch 1s with delay 1s and timeout 1s"]
				: []),
		]);
		const delta = emit.startsWith("changelog") ? ", _tp_delta" : "";
		return (
			`select window_start, k, ${list}${delta} from ${windowOver(random, feed.name, "t")}${whereOf(random)}` +
			`${substream ? " partition by k group by window_start" : " group by window_start, k"} emit ${emit}`
		);
	}
	const emit = random.pick([
		"periodic 1s",
		"periodic 1s",
		"changelog periodic 1s",
		"on update with batch 1s",
		"changelog on update with batch 1s",
		"on update",
		"per event",
		"last 100s on proctime",
		"periodic 1s repeat",
		"",
	]);
	const groups = random.pick([" group by k", " group by k", " group by v % 3", ""]);
	const keys = groups ? `${groups.slice(10)}, ` : "";
	return (
		`select ${substream ? "k, " : keys}${list}${emit.startsWith("changelog") ? ", _tp_delta" : ""} from ${sql}${whereOf(random)}` +
		`${substream ? " partition by k" : groups}${emit && ` emit ${emit}`}`
	);
}

/** Views that keep the rows of a query, what reads them while they grow, and what is in them in the end. */
function viewsOf(random: Random, feed: Feed): { creates: string[]; queries: string[]; finals: string[] } {
	const creates: string[] = [];
	const queries: string[] = [];
	const finals: string[] = [];
	const read = (name: string, columns: string): void => {
		queries.push(`select ${columns} from ${name}`);
		if (random.once(2)) queries.push(`select k, count(), max(a) from ${name} group by k emit on update`);
		finals.push(`select ${columns} from table(${name}) order by ${columns}`);
	};
	// Proton cannot leave out repeated keys of these types, and so a view would fail.
	const isHard = /nullable|tuple|array/.test(feed.keyType);
	const withoutHardKeys = (sql: string): string => (isHard ? sql.replaceAll(`dedup(${feed.name}, k`, `dedup(${feed.name}, id`) : sql);
	for (let i = 0; i < 2; i++) {
		// A view that fails before its first checkpoint goes on with the newest rows in Proton, and with the ones from its start here.
		// `EMIT PER EVENT` fails as soon as a row is taken back.
		const { sql, isWindowed, changes } = groupsOf(random, feed, feed.mode === "append");
		const columns = `${isWindowed ? "ws, " : ""}k, a${changes ? ", _tp_delta" : ""}`;
		creates.push(`create materialized view m${i} as ${withoutHardKeys(sql)}`);
		read(`m${i}`, columns);
	}
	const { sql: source, takesBack } = sourceOf(random, feed);
	const delta = takesBack ? ", _tp_delta" : "";
	creates.push(
		`create stream target (id int32, k ${feed.keyType}, a int32)${takesBack ? " settings mode='changelog'" : random.once(3) ? " primary key id settings mode='versioned_kv'" : ""}`,
		`create materialized view m2 into target as select id, k, v as a${delta} from ${withoutHardKeys(source)}${whereOf(random)}`,
		`create materialized view m3 as select k, max(a) as a, count() as b from m0 group by k emit on update`,
		`create view w as select id, k, v as a, v % 3 as b${feed.mode === "append" ? "" : ", _tp_delta"} from ${feed.name} where v > 0`,
	);
	read("target", "id, k, a");
	read("m3", "k, a, b");
	queries.push(
		`select id, k, a${feed.mode === "append" ? "" : ", _tp_delta"} from w`,
		`select b, count(), sum(a) from w group by b emit on update`,
		`select k, count()${takesBack ? "" : ", latest(a)"} from w group by k emit on update`,
	);
	finals.push("select count(), sum(a) from table(m2)", "select id, k, a from table(w) order by id, k, a");
	return { creates, queries, finals };
}

/** Whether all of `some` are there, each as often. */
function hasAll(lines: readonly string[], some: readonly string[]): boolean {
	const rest = [...lines];
	return some.every((line) => {
		const at = rest.indexOf(line);
		if (at >= 0) rest.splice(at, 1);
		return at >= 0;
	});
}

async function round(seed: number, engine: LocalEngine): Promise<void> {
	const random = new Random(seed);
	const isTimed = seed % 4 === 3;
	const s = new Feed(
		random,
		isTimed ? random.pick(["append", "append", "versioned_kv"]) : random.pick(["append", "append", "append", ...modes]),
	);
	const r = new Feed(random, random.pick(["append", ...modes]), { name: "r", keyType: s.keyType, timeType: s.timeType });
	const d = new Feed(random, "append", { name: "d", keyType: s.keyType, timeType: s.timeType });
	const only = new RegExp(option("only", ""));
	const makers: (() => string)[] = isTimed
		? [() => timedOf(random, s)]
		: [() => rowsOf(random, s), () => nestedOf(random, s), () => nestedOf(random, s), () => joinOf(random, s, r)];
	const queries = Array.from({ length: Number(option("queries", isTimed ? "36" : "30")) }, (_, i) => makers[i % makers.length]!());
	const views = isTimed ? { creates: [], queries: [], finals: [] } : viewsOf(random, s);
	const steps = Array.from({ length: Number(option("steps", isTimed ? "9" : "25")) }, () => {
		if (isTimed) return [...s.next(), 2600];
		return (random.once(3) ? r : s).next();
	}).flat();
	const chosen = [...new Set([...queries, ...views.queries])].filter((sql) => only.test(sql));
	/** The queries of the views that a query reads. */
	const behind = (sql: string): string =>
		views.creates
			.filter((create) => sql.includes(` from ${/ view (\w+)/.exec(create)?.[1]}`))
			.map((create) => create + behind(create.slice(create.indexOf(" as "))))
			.join("");
	await compareScript(
		engine,
		`seed ${seed}`,
		{
			creates: [s.create, r.create, d.create, ...d.next(), ...d.next(), ...views.creates],
			queries: chosen,
			steps,
			finals: views.finals.filter((sql) => only.test(sql)),
			pace: 200,
		},
		(sql, real, own) => {
			// How often an answer comes again is a matter of time. So is with two shards which one gives a window the last time.
			const isRepeated = / repeat| emit last /.test(sql) || (s.shards > 1 && /from (hop|tumble).* emit periodic/.test(sql));
			const once = (answer: Answer): Answer => (isRepeated ? { ...answer, lines: [...new Set(answer.lines)] } : answer);
			const verdict = compareAnswers(once(real), once(own));
			// Real Proton goes through substreams in the order of a hash table that depends on addresses when a moment is due for all of them.
			const isDue = isTimed || !/ emit (changelog )?(on update|per event|after window close)/.test(sql);
			const isChance = (s.shards > 1 || isDue) && /partition by /.test(sql + behind(sql));
			if (verdict === "other order" && isChance) return "same";
			// Real Proton ends some queries with "Pipeline stuck" when several shards give their rows to substreams.
			const stuck = real.lines.indexOf("error_code:49");
			if (s.shards > 1 && stuck >= 0 && real.lines[stuck + 1]?.startsWith("digraph") && isChance) {
				return hasAll(own.lines, real.lines.slice(0, stuck)) ? "same" : "different";
			}
			// Over groups of several shards real Proton takes the watermark away from most rows, so that substreams give few results or none.
			if (
				s.shards > 1 &&
				/ group by [^()]*\) (.* from x )?(where [^()]* )?partition by k/.test(sql) &&
				hasAll(own.lines, real.lines.filter(Boolean))
			)
				return "same";
			// What is computed of them comes to the same end by other ways.
			const isAround = isChance && / partition by [^()]*\)/.test(sql);
			const [wanted, found] = [real, own].map(({ lines }) => lines.at(-1));
			return isAround && real.lines.length === own.lines.length && wanted === found ? "same" : verdict;
		},
	);
}

await runRounds(round, { count: 8, workers: 2 });
