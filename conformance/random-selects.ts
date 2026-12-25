/**
 * Compares random SELECTs with those of a real Proton, with names, types and the order of the rows:
 * `node conformance/random-selects.ts [count] [seed]`. Give a server of your own in PROTON_URL: the queries also read from a stream and
 * some tables that are made there.
 */
import { type Column, ExpressionMaker, type Kind, kinds, makeColumn } from "./random-expressions.ts";
import { compareRandom, Random, type RandomQuery, runEverywhere, waitForRows } from "./random-queries.ts";

/** Something that a query can read from. The columns have the name of the table in front of them. */
interface Source {
	readonly sql: string;
	readonly columns: readonly Column[];
}

/** Kinds whose values are the same in each run, whatever the order of the rows is. */
const sortable: readonly Kind[] = ["int", "nullable", "string", "text", "float", "decimal", "time", "date", "bool", "word", "rare", "pair"];

/** The name of a column of each kind. */
const nameOf = (kind: Kind): string => kind.slice(0, 3);

/** Tables and a stream with a column of each kind, in several parts. */
const stored = ["table(random_stream)", "random_tree", "random_sorted", "random_memory"];

/** Sparse columns are sorted in another way in Proton, so rows with equal keys come in another order there. */
const noSparse = "ratio_of_defaults_for_sparse_serialization = 1";

function* definitions(): Generator<string> {
	const random = new Random(5);
	const types: Readonly<Record<Kind, string>> = {
		int: "int32",
		nullable: "nullable(int32)",
		string: "string",
		text: "nullable(string)",
		float: "float64",
		decimal: "decimal(10, 2)",
		time: "datetime('UTC')",
		date: "date",
		array: "array(uint64)",
		map: "map(string, int32)",
		pair: "tuple(uint8, string)",
		bool: "bool",
		word: "low_cardinality(string)",
		rare: "low_cardinality(nullable(string))",
	};
	const columns = ["n int32", ...kinds.map((kind) => `${nameOf(kind)} ${types[kind]}`)].join(", ");
	yield `CREATE STREAM random_stream (${columns}) SETTINGS ${noSparse}`;
	yield `CREATE STREAM random_tree (${columns}) ENGINE = MergeTree ORDER BY n SETTINGS index_granularity = 16, ${noSparse}`;
	yield `CREATE STREAM random_sorted (${columns}) ENGINE = MergeTree PARTITION BY boo ORDER BY (int, str) SETTINGS index_granularity = 8, ${noSparse}`;
	yield `CREATE STREAM random_memory (${columns}) ENGINE = Memory`;
	for (const name of ["random_tree", "random_sorted"]) yield `SYSTEM STOP MERGES ${name}`;
	for (const name of ["random_stream", "random_tree", "random_sorted", "random_memory"]) {
		for (const [from, rows] of [
			[0, 60],
			[60, 25],
		] as const) {
			const values = kinds.map((kind) => makeColumn[kind](random));
			const names = ["n", ...kinds.map(nameOf)].join(", ");
			yield `INSERT INTO ${name} (${names}) SELECT number::int32, ${values.join(", ")} FROM numbers(${from}, ${rows})`;
		}
	}
}

/** Makes the tables here and there, and waits until all rows can be read. */
async function makeTables(): Promise<void> {
	await dropTables();
	for (const sql of definitions()) await runEverywhere(sql);
	await waitForRows("random_stream", 85);
}

async function dropTables(): Promise<void> {
	for (const kind of ["stream", "tree", "sorted", "memory"]) {
		await runEverywhere(`DROP STREAM IF EXISTS random_${kind}`);
	}
}

class SelectMaker {
	readonly #random: Random;
	readonly #expressions: ExpressionMaker;
	#names = 0;
	/** Names after `WITH` that a query can read from. */
	readonly #common: { readonly name: string; readonly columns: readonly Column[] }[] = [];

	constructor(random: Random) {
		this.#random = random;
		this.#expressions = new ExpressionMaker(random);
		this.#expressions.subquery = (kind, isScalar) => {
			const value = makeColumn[kind](random);
			return isScalar
				? `(SELECT ${random.pick(["min", "max", "any"])}(${value}) FROM numbers(${1 + random.below(5)}))`
				: `(SELECT ${value} FROM numbers(${random.below(6)}))`;
		};
	}

	#name(prefix: string): string {
		return `${prefix}${++this.#names}`;
	}

	/** `number` and some columns made of it. */
	#base(): Source {
		const random = this.#random;
		const name = this.#name("t");
		if (random.once(4)) {
			const columns: Column[] = [{ sql: `${name}.n`, kind: "int" }, ...kinds.map((kind) => ({ sql: `${name}.${nameOf(kind)}`, kind }))];
			if (random.once(3)) {
				columns.push({ sql: `${name}.arr.size0::int32`, kind: "int" }, { sql: `(${name}.nul.null = 1)`, kind: "bool" });
				columns.push({ sql: `array_sort(${name}.map.keys)[1]`, kind: "string" }, { sql: `${name}.pai.2`, kind: "string" });
			}
			return { sql: `${random.pick(stored)} AS ${name}`, columns };
		}
		const chosen = kinds.filter(() => random.once(2));
		const rows = random.pick([0, 1, 5, 12, 12, 30, 200]);
		const items = ["number::int32 AS n", ...chosen.map((kind) => `${makeColumn[kind](random)} AS ${nameOf(kind)}`)];
		return {
			sql: `(SELECT ${items.join(", ")} FROM numbers(${rows})) AS ${name}`,
			columns: [{ sql: `${name}.n`, kind: "int" }, ...chosen.map((kind) => ({ sql: `${name}.${nameOf(kind)}`, kind }))],
		};
	}

	#source(depth: number): Source {
		const random = this.#random;
		if (this.#common.length > 0 && random.once(2)) {
			const { name, columns } = random.pick(this.#common);
			const alias = this.#name("t");
			return { sql: `${name} AS ${alias}`, columns: columns.map(({ sql, kind }) => ({ sql: `${alias}.${sql}`, kind })) };
		}
		if (depth > 0 && random.once(3)) {
			const { sql, columns } = this.query(depth - 1);
			const alias = this.#name("t");
			return { sql: `(${sql}) AS ${alias}`, columns: columns.map((column) => ({ ...column, sql: `${alias}.${column.sql}` })) };
		}
		return this.#base();
	}

	#join(left: Source, right: Source): Source {
		const random = this.#random;
		const kind = random.pick(["INNER", "INNER", "LEFT", "LEFT", "RIGHT", "FULL", "ANY LEFT", "SEMI LEFT", "ANTI LEFT", "CROSS"]);
		const columns = [...left.columns, ...right.columns];
		const shared = left.columns.filter(({ sql }) => sql.endsWith(".n") && right.columns.some((column) => column.sql.endsWith(".n")));
		if (shared.length > 0 && !kind.includes("CROSS") && random.once(8)) {
			return { sql: `${left.sql} ${kind} JOIN ${right.sql} USING (n)`, columns };
		}
		if (kind === "CROSS" || left.columns.length === 0 || right.columns.length === 0) {
			return { sql: `${left.sql} CROSS JOIN ${right.sql}`, columns };
		}
		// Each side of an equality has to use its own table.
		const equality = (): string => {
			const pairs = left.columns.flatMap(({ sql, kind: of }) => {
				const other = right.columns.filter((column) => column.kind === of);
				return other.length > 0 && of !== "float" ? [{ sql, other: random.pick(other).sql, of }] : [];
			});
			if (pairs.length === 0) return `${random.pick(left.columns).sql}::string = ${random.pick(right.columns).sql}::string`;
			const { sql, other, of } = random.pick(pairs);
			if (of === "int" && random.once(3)) return `${sql} + ${random.below(3)} = ${other}`;
			return random.once(8) ? `${other} = ${sql}` : `${sql} = ${other}`;
		};
		const on = random.once(4) ? `${equality()} AND ${equality()}` : equality();
		const ints = [left, right].map((side) => side.columns.filter((column) => column.kind === "int"));
		if ((kind === "INNER" || kind === "LEFT") && ints.every((list) => list.length > 0) && random.once(6)) {
			const [low, high] = ints.map((list) => random.pick(list).sql);
			return {
				sql: `${left.sql} ASOF ${kind} JOIN ${right.sql} ON ${equality()} AND ${low} ${random.pick([">=", ">", "<=", "<"])} ${high}`,
				columns,
			};
		}
		// Conditions on one side only are not for every kind.
		const more = kind === "INNER" && random.once(4) ? ` AND ${this.#expressions.make("bool", left.columns, 1)}` : "";
		return { sql: `${left.sql} ${kind} JOIN ${right.sql} ON ${on}${more}`, columns };
	}

	#window(columns: readonly Column[]): string {
		const random = this.#random;
		if (random.once(8)) {
			const range = random.pick(["2 PRECEDING AND CURRENT ROW", "1 PRECEDING AND 1 FOLLOWING", "CURRENT ROW AND UNBOUNDED FOLLOWING"]);
			return `(ORDER BY ${this.#expressions.make("int", columns, 1)}${random.pick(["", " DESC"])} RANGE BETWEEN ${range})`;
		}
		const partition = random.once(2) ? `PARTITION BY ${this.#expressions.make(random.pick(sortable), columns, 1)} ` : "";
		const order = random.once(5) ? "" : `ORDER BY ${this.#order(columns, 2)}`;
		const start = random.pick(["UNBOUNDED PRECEDING", "1 PRECEDING", "2 PRECEDING", "CURRENT ROW"]);
		const end = random.pick(["UNBOUNDED FOLLOWING", "1 FOLLOWING", "CURRENT ROW"]);
		const frame = order && random.once(2) ? ` ROWS BETWEEN ${start} AND ${end}` : "";
		return `(${partition}${order}${frame})`;
	}

	#windowCall(columns: readonly Column[], window: string): string {
		const random = this.#random;
		const of = (kind: Kind): string => this.#expressions.make(kind, columns, 1);
		const call = random.pick<() => string>([
			() => random.pick(["row_number()", "rank()", "dense_rank()"]),
			() => `nth_value(${of("int")}, ${1 + random.below(3)})`,
			() => `${random.pick(["sum", "avg", "min", "max", "count"])}(${of(random.pick(["int", "nullable", "float"] as const))})`,
			() => `${random.pick(["first_value", "last_value", "any", "group_array"])}(${of(random.pick(sortable))})`,
			() =>
				`${random.pick(["lag_in_frame", "lead_in_frame"])}(${of(random.pick(["int", "string", "nullable"] as const))}, ${random.below(3)})`,
		])();
		return `${call} OVER ${window}`;
	}

	#order(columns: readonly Column[], most: number): string {
		const random = this.#random;
		return Array.from({ length: 1 + random.below(most) }, () => {
			const direction = random.pick(["", "", " ASC", " DESC", " DESC NULLS FIRST", " ASC NULLS FIRST", " DESC NULLS LAST"]);
			return `${this.#expressions.make(random.pick(sortable), columns, 1)}${direction}`;
		}).join(", ");
	}

	#limit(ties: boolean): string {
		const random = this.#random;
		const count = random.pick([0, 1, 3, 10]);
		if (ties && random.once(4)) return ` LIMIT ${count} WITH TIES`;
		return ` LIMIT ${count}${random.once(3) ? ` OFFSET ${random.pick([0, 1, 4])}` : ""}`;
	}

	/** What stands in front of `GROUP BY`, that itself, and the columns that are left. */
	#grouping(columns: readonly Column[]): { keys: readonly Column[]; clause: string; hasSubtotals: boolean } {
		const random = this.#random;
		const keys = Array.from({ length: random.pick([1, 1, 2, 3]) }, () => {
			const kind = random.pick(sortable);
			return { sql: this.#expressions.make(kind, columns, 1), kind };
		});
		const list = keys.map(({ sql }) => sql);
		const mode = random.below(9);
		if (mode === 0) return { keys, clause: ` GROUP BY ROLLUP(${list.join(", ")})`, hasSubtotals: true };
		if (mode === 1) return { keys, clause: ` GROUP BY CUBE(${list.join(", ")})`, hasSubtotals: true };
		if (mode === 2) {
			const sets = [list, ...list.map((key) => [key]), []].filter((_, i) => i === 0 || !random.once(3));
			return { keys, clause: ` GROUP BY GROUPING SETS (${sets.map((set) => `(${set.join(", ")})`).join(", ")})`, hasSubtotals: true };
		}
		const totals = mode === 3 ? " WITH TOTALS" : mode === 4 ? " WITH ROLLUP" : "";
		return { keys, clause: ` GROUP BY ${list.join(", ")}${totals}`, hasSubtotals: totals !== "" };
	}

	/** `ORDER BY … WITH FILL` over one of the columns of the result. */
	#fill(columns: readonly Column[]): string | undefined {
		const random = this.#random;
		const found = columns.find(({ kind }) => kind === "int" || kind === "time");
		if (!found) return undefined;
		const down = random.once(3);
		const isTime = found.kind === "time";
		const [low, high] = isTime
			? ["to_datetime('2023-11-14 21:00:00', 'UTC')", "to_datetime('2023-11-15 09:00:00', 'UTC')"]
			: [String(-random.below(4)), String(random.below(12))];
		const from = random.once(2) || isTime ? ` FROM ${down ? high : low}` : "";
		const to = random.once(2) || isTime ? ` TO ${down ? low : high}` : "";
		const step = isTime
			? ` STEP ${down ? "-" : ""}INTERVAL 1 HOUR`
			: random.once(2)
				? ` STEP ${down ? "-" : ""}${1 + random.below(3)}`
				: "";
		const others = columns.filter(({ kind, sql }) => kind === "int" && sql !== found.sql);
		const other = others.length > 0 && random.once(3) ? random.pick(others).sql : undefined;
		const interpolate = other ? ` INTERPOLATE (${other} AS ${other} + ${random.below(3)})` : "";
		return ` ORDER BY ${found.sql}${down ? " DESC" : ""} WITH FILL${from}${to}${step}${interpolate}`;
	}

	/** A query with `*` and such for its columns. */
	#asterisk(depth: number): Source {
		const random = this.#random;
		const { sql, columns } = this.query(depth - 1);
		const [first] = columns;
		const name = this.#name("t");
		const lists = ["*", "COLUMNS('^[cu]')", `${name}.*`, `* EXCEPT (${first?.sql})`, `* REPLACE (${first?.sql} AS ${first?.sql})`];
		const list = random.pick(first ? lists : ["*"]);
		const left = list.includes("EXCEPT") ? columns.filter((column) => column.sql !== first!.sql) : columns;
		return { sql: `SELECT ${list} FROM (${sql}) AS ${name}${random.once(3) ? this.#limit(false) : ""}`, columns: left };
	}

	#select(depth: number): Source {
		const random = this.#random;
		if (depth > 0 && random.once(12)) return this.#asterisk(depth);
		const expressions = this.#expressions;
		let source = this.#source(depth);
		for (let tables = 1; tables < 3 && random.once(4); tables++) source = this.#join(source, this.#source(depth));
		let { columns } = source;
		let from = ` FROM ${source.sql}`;
		if (random.once(12)) {
			const element = this.#name("e");
			from += `${random.once(2) ? " LEFT" : ""} ARRAY JOIN ${expressions.make("array", columns, 1)} AS ${element}`;
			columns = [...columns, { sql: `${element}::int32`, kind: "int" }];
		}
		if (/^random_(tree|sorted) AS \w+$/.test(source.sql) && random.once(3)) from += ` PREWHERE ${expressions.make("bool", columns, 1)}`;
		if (random.once(2)) from += ` WHERE ${expressions.make("bool", columns, 2)}`;

		const items: { sql: string; kind?: Kind }[] = [];
		const wanted = 1 + random.below(3);
		let visible = columns;
		let named = "";
		if (random.once(3)) {
			const { keys, clause, hasSubtotals } = random.once(5) ? { keys: [], clause: "", hasSubtotals: false } : this.#grouping(columns);
			items.push(...keys);
			const aggregates = Array.from({ length: wanted }, () => expressions.aggregate(columns));
			items.push(...aggregates);
			if (hasSubtotals && keys.length > 0 && !clause.includes("TOTALS") && random.once(2)) items.push({ sql: `grouping(${keys[0]!.sql})` });
			from += clause;
			visible = [...keys, ...aggregates.filter((item): item is Column => item.kind !== undefined)];
			if (clause && random.once(4)) from += ` HAVING ${expressions.make("bool", visible, 1)}`;
			if (keys.length > 0 && random.once(6)) items.push({ sql: this.#windowCall(visible, this.#window(visible)) });
		} else {
			for (let i = 0; i < wanted; i++) {
				const kind = random.pick(kinds);
				items.push({ sql: expressions.make(kind, columns, 2), kind });
			}
			if (random.once(15)) items.push({ sql: `array_join(${expressions.make("array", columns, 1)})::int32`, kind: "int" });
			if (random.once(5)) {
				named = random.once(2) ? this.#name("w") : "";
				const window = this.#window(columns);
				items.push({ sql: this.#windowCall(columns, named || window) });
				if (named) from += ` WINDOW ${named} AS ${window}`;
			}
		}

		const result: Column[] = [];
		const list = items.map(({ sql, kind }) => {
			const name = this.#name("c");
			if (kind) result.push({ sql: name, kind });
			return `${sql} AS ${name}`;
		});
		const distinct = random.once(8) ? `DISTINCT ${random.once(4) && result.length > 0 ? `ON (${random.pick(result).sql}) ` : ""}` : "";
		const isTied = (distinct && !distinct.includes(" ON ")) || named !== "" || result.length === 0;
		if (random.once(2)) {
			const fill = random.once(5) ? this.#fill(result) : undefined;
			from += fill ?? ` ORDER BY ${this.#order(isTied && result.length > 0 ? result : [...visible, ...result], 3)}`;
			if (!fill && random.once(6) && result.length > 0)
				from += ` LIMIT ${1 + random.below(3)}${random.once(4) ? " OFFSET 1" : ""} BY ${random.pick(result).sql}`;
			if (random.once(3)) from += this.#limit(!fill && !from.includes(" BY c"));
		} else if (random.once(6)) from += this.#limit(false);
		return { sql: `SELECT ${distinct}${list.join(", ")}${from}`, columns: result };
	}

	/** A whole query, which can be a union. */
	query(depth: number): Source {
		const random = this.#random;
		if (!random.once(10)) return this.#select(depth);
		const chosen = Array.from({ length: 1 + random.below(3) }, () => random.pick(sortable));
		const part = (): string => {
			const { sql, columns } = this.#source(depth);
			const items = chosen.map((kind, i) => `${this.#expressions.make(kind, columns, 1)} AS u${i}`);
			return `SELECT ${items.join(", ")} FROM ${sql}${random.once(3) ? ` WHERE ${this.#expressions.make("bool", columns, 1)}` : ""}`;
		};
		const between = random.pick([" UNION ALL ", " UNION ALL ", " UNION DISTINCT ", " INTERSECT ", " EXCEPT "]);
		const sql = Array.from({ length: 2 + random.below(2) }, part).join(between);
		return { sql, columns: chosen.map((kind, i) => ({ sql: `u${i}`, kind })) };
	}

	make(): string {
		const random = this.#random;
		const definitions: string[] = [];
		while (random.once(5) && definitions.length < 2) {
			const { sql, columns } = this.query(1);
			const name = this.#name("q");
			definitions.push(`${name} AS (${sql})`);
			this.#common.push({ name, columns });
		}
		return `${definitions.length > 0 ? `WITH ${definitions.join(", ")} ` : ""}${this.query(2).sql}`;
	}
}

const settingValues: Readonly<Record<string, readonly string[]>> = {
	join_use_nulls: ["1"],
	max_block_size: ["2", "7", "100"],
	enable_optimize_predicate_expression: ["0"],
	query_plan_enable_optimizations: ["0"],
	extremes: ["1"],
	any_join_distinct_right_table_keys: ["1"],
	join_algorithm: ["partial_merge", "full_sorting_merge", "hash"],
	prefer_column_name_to_alias: ["1"],
	optimize_distinct_in_order: ["1"],
	optimize_rewrite_sum_if_to_count_if: ["0"],
	optimize_aggregators_of_group_by_keys: ["0"],
	optimize_group_by_function_keys: ["0"],
	optimize_redundant_functions_in_order_by: ["0"],
	optimize_duplicate_order_by_and_distinct: ["1"],
	totals_mode: ["before_having", "after_having_inclusive", "after_having_auto"],
	short_circuit_function_evaluation: ["disable", "force_enable"],
	transform_null_in: ["1"],
	compile_expressions: ["0"],
	optimize_read_in_order: ["0"],
	optimize_aggregation_in_order: ["1"],
	optimize_move_to_prewhere: ["0"],
	optimize_trivial_count_query: ["0"],
	group_by_two_level_threshold: ["1"],
	max_bytes_before_external_group_by: ["1"],
	max_bytes_before_external_sort: ["1"],
	convert_query_to_cnf: ["1"],
	optimize_group_by_constant_keys: ["0"],
	enable_positional_arguments: ["0"],
	aggregate_functions_null_for_empty: ["1"],
	force_grouping_standard_compatibility: ["0"],
	optimize_move_functions_out_of_any: ["1"],
	optimize_if_chain_to_multiif: ["1"],
	optimize_if_transform_strings_to_enum: ["1"],
	optimize_arithmetic_operations_in_aggregate_functions: ["0"],
	optimize_syntax_fuse_functions: ["1"],
	optimize_functions_to_subcolumns: ["1"],
	join_any_take_last_row: ["1"],
	cast_keep_nullable: ["1"],
	optimize_sorting_by_input_stream_properties: ["0"],
	query_plan_filter_push_down: ["0"],
	query_plan_read_in_order: ["1"],
	query_plan_aggregation_in_order: ["0"],
	query_plan_remove_redundant_sorting: ["1"],
	optimize_monotonous_functions_in_order_by: ["0"],
	optimize_respect_aliases: ["0"],
	enable_unaligned_array_join: ["1"],
	max_joined_block_size_rows: ["3"],
	count_distinct_implementation: ["uniq"],
};

await makeTables();

await compareRandom((random): RandomQuery => {
	const settings: Record<string, string> = { max_threads: "1" };
	for (const [name, values] of Object.entries(settingValues)) if (random.once(12)) settings[name] = random.pick(values);
	// Proton gives rows without a partner once more for each part of a block that is taken apart.
	if (settings.join_algorithm === "partial_merge") delete settings.max_joined_block_size_rows;
	return { sql: new SelectMaker(random).make(), settings };
}, makeTables);
await dropTables();
