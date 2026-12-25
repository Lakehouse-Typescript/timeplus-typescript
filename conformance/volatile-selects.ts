/**
 * Compares SELECTs with functions whose values are not the same each time, or depend on the rows around: `rand()`, `uuid()`, `now64()`,
 * `running_difference()` and such: first a fixed list, then random ones. The answers do not depend on chance: they say which share of the rows meets a condition, so they show if
 * an expression is computed twice where Proton does it once, before a filter instead of after it, or once for many rows:
 * `node conformance/volatile-selects.ts [count] [seed]`. Give a server of your own in PROTON_URL.
 */
import { compareAll, compareRandom, type Random, type RandomQuery, runEverywhere, waitForRows } from "./random-queries.ts";

/** So many rows that a share is known well enough. */
const rows = 40_000;

/** Shares are told in 64ths: rows depend on five random bits at most, and the values that are counted on one more. */
const share = (count: string): string => `round(${count} * 64 / ${rows})`;

/** Expressions that are 0 for half of the rows and 1 for the others, by chance. */
const bits = [
	"rand() % 2",
	"rand(1) % 2",
	"rand(n) % 2",
	"rand64() % 2",
	"rand64(2) % 2",
	"to_uint8(rand_uniform(0, 1) < 0.5)",
	"to_uint8(rand_normal(0, 1) < 0)",
	"rand_bernoulli(0.5)",
	"to_uint8(to_string(uuid()) < '8')",
	"length(random_printable_ascii(1)) * (rand(3) % 2)",
	"to_uint8(array_exists(x -> (rand() % 2 = x), [1]))",
	"array_sum(array_map(x -> (rand(x) % 2), [n]))",
	"array_sum(array_map(x -> (rand(x) % 2), [1, 2, 3])) % 2",
	"length(array_filter(x -> (rand64() % 2 = 0), [n]))",
	"array_map(x -> (x + rand(n)), [1])[1] % 2",
];

/** Expressions that depend on the rows around, for rows that come one after the other. */
const ofNeighbors = [
	"to_uint8(running_difference(n) = 1)",
	"to_uint8(neighbor(n, 1) = (n + 1))",
	"to_uint8(neighbor(n, -1, 0) = (n - 1))",
	"row_number_in_block() % 2",
	"to_uint8((row_number_in_block() + n) % 2)",
	"to_uint8(running_difference(n % 2) = 1)",
	"to_uint8(running_difference(to_int64(n)) IN (0, 1))",
];

/** Expressions with a value for the whole query, for a subquery, or for each row. */
const volatile = [
	"now64(9)",
	"now()",
	"today()",
	"rand_constant()",
	"rand()",
	"rand(1)",
	"rand64()",
	"uuid()",
	"random_printable_ascii(20)",
	"random_fixed_string(20)",
	"rand_uniform(0, 1)",
	"(SELECT now64(9))",
	"(SELECT rand64())",
	"(SELECT uuid())",
	"to_string(uuid())",
	"[rand64(1), rand64(2)]",
	"(rand64(), 1)",
	"array_map(x -> rand64(x), [1, 2, 3])",
	"array_map(x -> rand64(), [1, 2, 3])",
	"to_date(now64(9))",
	"now64(9) + INTERVAL 1 SECOND",
	"if(true, rand64(), 1)",
	"materialize(now64(9))",
	"identity(rand64())",
	"row_number_in_block()",
	"running_difference(number)",
	"neighbor(number, 1)",
];

/** Queries in which the answer is the same for all values that they can have. */
const questions: readonly ((call: string) => string)[] = [
	(call) => `SELECT uniq_exact(t) FROM (SELECT ${call} AS t FROM numbers(1000))`,
	(call) => `SELECT uniq_exact(${call}) FROM numbers(1000)`,
	(call) => `SELECT count_if(t = s) FROM (SELECT ${call} AS t, t AS s FROM numbers(100))`,
	(call) => `SELECT count_if(t = s) FROM (SELECT ${call} AS t, ${call} AS s FROM numbers(100))`,
	(call) => `SELECT count_if(${call} = ${call}) FROM numbers(100)`,
	(call) => `SELECT is_constant(${call}), to_type_name(${call}) FROM numbers(1)`,
	(call) => `WITH ${call} AS r SELECT count_if(r = r), uniq_exact(r), uniq_exact(${call}) FROM numbers(100)`,
	(call) => `SELECT count() FROM numbers(100) WHERE ${call} = ${call}`,
	(call) => `SELECT uniq_exact(t) FROM (SELECT ${call} AS t FROM numbers(100) UNION ALL SELECT ${call} AS t FROM numbers(100))`,
	(call) => `SELECT count() FROM (SELECT ${call} AS t FROM numbers(100) GROUP BY t)`,
	(call) => `SELECT count(), max(c) FROM (SELECT count() AS c FROM numbers(100) GROUP BY ${call})`,
	(call) => `SELECT count(), max(c), uniq_exact(t) FROM (SELECT ${call} AS t, count() AS c FROM numbers(100) GROUP BY ${call})`,
	(call) => `SELECT count(), uniq_exact(t) FROM (SELECT ${call} AS t FROM numbers(100) GROUP BY number)`,
	(call) => `SELECT count(), uniq_exact(t) FROM (SELECT ${call} AS t, number FROM numbers(100) GROUP BY number, t WITH ROLLUP)`,
	(call) => `SELECT count(), uniq_exact(t) FROM (SELECT ${call} AS t FROM numbers(100) GROUP BY number HAVING ${call} = ${call})`,
	(call) => `SELECT count(), uniq_exact(t) FROM (SELECT ${call} AS t FROM numbers(100) ORDER BY ${call} LIMIT 30)`,
	(call) => `SELECT count() FROM (SELECT DISTINCT ${call} FROM numbers(100))`,
	(call) => `SELECT count() FROM (SELECT number FROM numbers(100) LIMIT 1 BY ${call})`,
	(call) => `SELECT max(c), min(c) FROM (SELECT count() OVER (PARTITION BY ${call}) AS c FROM numbers(100))`,
	(call) => `SELECT max(r), min(r) FROM (SELECT row_number() OVER (ORDER BY ${call}) AS r, number FROM numbers(100))`,
	(call) => `SELECT count(), uniq_exact(t) FROM (SELECT ${call} AS t FROM numbers(10) ARRAY JOIN [1, 2] AS x)`,
	(call) => `SELECT count(), uniq_exact(t) FROM (SELECT ${call} AS t, array_join([1, 2]) AS x FROM numbers(10))`,
	(call) =>
		`SELECT count() FROM (SELECT ${call} AS t FROM numbers(9)) AS a CROSS JOIN (SELECT ${call} AS t FROM numbers(9)) AS b WHERE a.t = b.t`,
	(call) =>
		`WITH q AS (SELECT number, ${call} AS t FROM numbers(99)) SELECT count(), count_if(a.t = b.t) FROM q AS a JOIN q AS b ON a.number = b.number`,
	(call) => `SELECT array_uniq(array_map(y -> ${call}, range(50))) FROM numbers(1)`,
	(call) => `SELECT uniq_exact(if(number % 2 = 0, ${call}, ${call})) FROM numbers(100)`,
	(call) =>
		`SELECT uniq_exact(t), count() FROM (SELECT ${call.replace("(number", "(n")} AS t FROM volatile_tree PREWHERE n % 400 = 1 WHERE t = t)`,
	(call) =>
		`SELECT uniq_exact(t), count() FROM (SELECT ${call.replace("(number", "(n")} AS t, n FROM table(volatile_stream)) WHERE t = t AND n % 400 = 1`,
	(call) => `SELECT count() FROM (SELECT ${call} AS t FROM numbers(100)) WHERE t IN (SELECT ${call} FROM numbers(100))`,
];

const tables = ["volatile_tree", "table(volatile_stream)", "volatile_memory", "numbers"] as const;

async function dropTables(): Promise<void> {
	for (const kind of ["tree", "stream", "memory"]) await runEverywhere(`DROP STREAM IF EXISTS volatile_${kind}`);
}

async function makeTables(): Promise<void> {
	await dropTables();
	await runEverywhere("CREATE STREAM volatile_tree (n uint64, e uint8) ENGINE = MergeTree ORDER BY n SETTINGS index_granularity = 1024");
	await runEverywhere("CREATE STREAM volatile_stream (n uint64, e uint8)");
	await runEverywhere("CREATE STREAM volatile_memory (n uint64, e uint8) ENGINE = Memory");
	await runEverywhere("SYSTEM STOP MERGES volatile_tree");
	for (const kind of ["tree", "stream", "memory"]) {
		for (const [from, count] of [
			[0, 24_000],
			[24_000, 16_000],
		]) {
			await runEverywhere(`INSERT INTO volatile_${kind} (n, e) SELECT number, number % 2 FROM numbers(${from}, ${count})`);
		}
	}
	await waitForRows("volatile_stream", rows);
}

/** A subquery with the columns `n`, which has other values in each row, and the bits `a` and `b`. */
class QueryMaker {
	readonly #random: Random;
	/** How many random bits decide whether a row is there. */
	#filters = 0;
	#isStateful = false;
	#names = 0;
	readonly #common: string[] = [];

	constructor(random: Random) {
		this.#random = random;
	}

	get isStateful(): boolean {
		return this.#isStateful;
	}

	#bit(): string {
		if (this.#random.below(6) > 0) return this.#random.pick(bits);
		this.#isStateful = true;
		return this.#random.pick(ofNeighbors);
	}

	/** One filter more, unless there are three already. */
	#canFilter(): boolean {
		return this.#filters < 3 && ++this.#filters > 0;
	}

	#condition(bit: string): string {
		const random = this.#random;
		return random.pick([
			`${bit} = 0`,
			`${bit} = 1`,
			`NOT (${bit})`,
			`(${bit}) IN (1)`,
			`(${bit}) != 1`,
			`to_bool(${bit})`,
			`(${bit} = 0) AND (n >= 0)`,
		]);
	}

	#source(): string {
		const random = this.#random;
		const table = random.pick(tables);
		const [a, b] = [this.#bit(), this.#bit()];
		const second = random.pick([b, b, "a", a, `(a + ${b}) % 2`]);
		if (table === "numbers") {
			const names = `SELECT number AS n, ${a} AS a, ${second} AS b FROM numbers(${rows})`;
			return random.once(3) && this.#canFilter() ? `${names} WHERE ${this.#condition(random.pick([a, "a", "b"]))}` : names;
		}
		let sql = `SELECT n, ${a} AS a, ${second} AS b FROM ${table}`;
		if (table === "volatile_tree" && random.once(4) && this.#canFilter()) sql += ` PREWHERE ${this.#condition(random.pick([a, b, "a"]))}`;
		if (random.once(3) && this.#canFilter()) sql += ` WHERE ${this.#condition(random.pick([a, b, "a", "b", "e"]))}`;
		if (random.once(6)) sql += ` ORDER BY ${random.pick(["n", "a, n", `${a}, n`, "n DESC", "b, n"])}`;
		return sql;
	}

	/** One more SELECT around, or a join or union of several. */
	#around(inner: string, depth: number): string {
		const random = this.#random;
		const name = `t${++this.#names}`;
		const from = `(${inner}) AS ${name}`;
		switch (random.below(17)) {
			case 0:
			case 1:
				return this.#canFilter() ? `SELECT n, a, b FROM ${from} WHERE ${this.#condition(random.pick(["a", "b"]))}` : inner;
			case 2:
				return `SELECT n, a, b FROM ${from} WHERE n % 2 = ${random.below(2)}`;
			case 3:
				return `SELECT n, a, b FROM ${from} ORDER BY ${random.pick(["a, n", "n", "b DESC, n", "rand()", "n DESC"])}${random.once(2) ? ` LIMIT ${rows}` : ""}`;
			case 4:
				return `SELECT DISTINCT n, a, b FROM ${from}`;
			case 5:
				return `SELECT n, any(${name}.a) AS a, max(${name}.b) AS b FROM ${from} GROUP BY n`;
			case 6:
				return `SELECT n, a, b FROM ${from} GROUP BY n, a, b${random.once(2) && this.#canFilter() ? ` HAVING ${this.#condition(random.pick(["a", "b"]))}` : ""}`;
			case 7: {
				const bit = random.pick(bits);
				return `SELECT n, ${bit} AS a, any(${name}.b) AS b FROM ${from} GROUP BY n, ${bit}`;
			}
			case 8:
				return `SELECT n, ${name}.b AS a, ${name}.a AS b FROM ${from}`;
			case 9:
				return `SELECT n, a, ${this.#bit()} AS b FROM ${from}`;
			case 10:
				return `SELECT n, a, (a + ${name}.b) % 2 AS b FROM ${from}`;
			case 11: {
				const other = `u${this.#names}`;
				const right = depth > 0 ? this.#subquery(depth - 1) : this.#source();
				const kind = random.pick(["INNER JOIN", "LEFT JOIN", "ANY LEFT JOIN", "SEMI LEFT JOIN", "FULL JOIN"]);
				const second = random.pick([`${name}.b`, `${other}.b`, `${other}.a`]);
				const on = random.pick([`ON ${name}.n = ${other}.n`, "USING (n)"]);
				return `SELECT ${name}.n AS n, ${name}.a AS a, ${second} AS b FROM ${from} ${kind} (${right}) AS ${other} ${on}`;
			}
			case 12:
				return `SELECT n, a, b FROM (${inner}) WHERE n % 2 = 0 UNION ALL SELECT n, a, b FROM (${depth > 0 ? this.#subquery(depth - 1) : this.#source()}) WHERE n % 2 = 1`;
			case 13:
				return `SELECT n, a, min(${name}.b) OVER (PARTITION BY n) AS b FROM ${from}`;
			case 14:
				return `SELECT n, a, b FROM ${from} ARRAY JOIN [0, 1] AS x WHERE x = 0`;
			case 15: {
				const shared = `q${this.#names}`;
				this.#common.push(`${shared} AS (${inner})`);
				if (random.once(2)) return `SELECT n, a, b FROM ${shared}`;
				return `SELECT x.n AS n, x.a AS a, y.${random.pick(["a", "b"])} AS b FROM ${shared} AS x INNER JOIN ${shared} AS y ON x.n = y.n`;
			}
			default:
				return this.#canFilter() ? `SELECT n, a, b FROM ${from} WHERE n IN (SELECT n FROM (${this.#source()}) WHERE a = 0)` : inner;
		}
	}

	#subquery(depth: number): string {
		let sql = this.#source();
		for (let i = 0; i < depth; i++) sql = this.#around(sql, depth - 1);
		return sql;
	}

	make(): string {
		const sql = this.#subquery(this.#random.below(4));
		const counts = ["count()", "count_if(a = 1)", "count_if(b = 1)", "count_if(a = b)", "uniq_exact(n)"].map(share).join(", ");
		const shared = this.#common.length > 0 ? `WITH ${this.#common.join(", ")} ` : "";
		return `${shared}SELECT ${counts} FROM (${sql})`;
	}
}

function* everyQuestion(): Generator<RandomQuery> {
	for (const call of volatile) {
		// It is the start of the query here, and the same in all subqueries. In Proton each subquery looks at the clock when it is analyzed.
		const isStart = /^[^(]*(\(now64\(9\)\)|\(9\).*)$/.test(call) && !call.startsWith("to_date");
		for (const ask of questions) {
			const sql = ask(call);
			if (isStart && / UNION | JOIN \(?(SELECT|q) | IN \(SELECT/.test(sql)) continue;
			yield { sql, settings: { max_threads: "1" }, tries: 3 };
		}
	}
}

await makeTables();
await compareAll(everyQuestion(), makeTables);
await compareRandom((random): RandomQuery => {
	const maker = new QueryMaker(random);
	const sql = maker.make();
	const settings: Record<string, string> = { max_threads: maker.isStateful || random.once(2) ? "1" : "4" };
	if (random.once(10)) settings.query_plan_enable_optimizations = "0";
	if (random.once(10)) settings.enable_optimize_predicate_expression = "0";
	if (random.once(10)) settings.optimize_move_to_prewhere = "0";
	if (random.once(10)) settings.max_block_size = "1000";
	if (random.once(10)) settings.join_algorithm = random.pick(["partial_merge", "full_sorting_merge", "grace_hash", "parallel_hash"]);
	return { sql, settings, tries: 3 };
}, makeTables);
await dropTables();
