/** Random expressions of a wanted type over the columns of a query. */
import type { Random } from "./random-queries.ts";

export type Kind =
	"int" | "nullable" | "string" | "text" | "float" | "decimal" | "time" | "date" | "array" | "map" | "pair" | "bool" | "word" | "rare";

export interface Column {
	readonly sql: string;
	readonly kind: Kind;
}

/** How a column of each kind is made of the column `number`. */
export const makeColumn: Readonly<Record<Kind, (random: Random) => string>> = {
	int: (random) => `(number * ${random.pick([1, 3, 7])} % ${random.pick([2, 5, 9, 1000])})::int32`,
	nullable: (random) => `if(number % ${random.pick([2, 3, 5])} = 1, null, number % ${random.pick([3, 4, 50])})::nullable(int32)`,
	string: (random) => `concat('${random.pick(["", "a", "é"])}', to_string(number % ${random.pick([2, 6, 11])}))`,
	text: (random) => `if(number % ${random.pick([2, 4])} = 0, null, to_string(number % ${random.pick([3, 7])}))::nullable(string)`,
	float: (random) => `number / ${random.pick([4, 8])} - ${random.pick([0, 2])}`,
	decimal: (random) => `(number % ${random.pick([3, 8])})::decimal(10, ${random.pick([0, 2])})`,
	time: (random) => `to_datetime(1700000000 + number * ${random.pick([1, 600, 90000])}, 'UTC')`,
	date: (random) => `(to_date('2023-11-14') + number % ${random.pick([2, 40])})`,
	array: (random) => `range(number % ${random.pick([2, 4])})`,
	map: (random) => `map_cast('a', (number % ${random.pick([2, 5])})::int32, to_string(number % 3), 7::int32)`,
	pair: (random) => `(number % ${random.pick([2, 3])}, to_string(number % ${random.pick([2, 4])}))::tuple(uint8, string)`,
	bool: (random) => `number % ${random.pick([2, 3])} = 0`,
	word: (random) => `to_string(number % ${random.pick([2, 5])})::low_cardinality(string)`,
	rare: (random) =>
		`if(number % ${random.pick([2, 3])} = 0, null, to_string(number % ${random.pick([2, 5])}))::low_cardinality(nullable(string))`,
};
export const kinds = Object.keys(makeColumn) as readonly Kind[];

/** Kinds with a plain order. */
const comparable = ["int", "nullable", "string", "text", "float", "decimal", "time", "date", "word", "rare", "pair"] as const;

const literals: Readonly<Record<Kind, readonly string[]>> = {
	int: ["0", "1", "2", "-3", "7", "100"],
	nullable: ["null", "1", "2"],
	string: ["''", "'1'", "'a2'", "'zz'"],
	text: ["null", "'1'", "'3'"],
	float: ["0.5", "2.25", "-1."],
	decimal: ["1::decimal(10, 2)", "2.5::decimal(9, 1)"],
	time: ["to_datetime('2023-11-14 22:13:21', 'UTC')", "to_datetime('2024-01-01 00:00:00', 'UTC')"],
	date: ["to_date('2023-11-20')", "to_date('2024-02-29')"],
	array: ["[1, 2]", "[1::uint64]", "[]::array(uint64)"],
	map: ["map_cast('a', 1::int32)", "map_cast()::map(string, int32)"],
	pair: ["(1::uint8, 'a')", "(0::uint8, '1')"],
	bool: ["true", "false"],
	word: ["'1'::low_cardinality(string)", "'x'::low_cardinality(string)"],
	rare: ["null::low_cardinality(nullable(string))", "'1'::low_cardinality(nullable(string))"],
};

export class ExpressionMaker {
	readonly #random: Random;
	/** Makes a subquery with one row, or with several of them, for expressions. */
	subquery?: (kind: Kind, isScalar: boolean) => string;

	constructor(random: Random) {
		this.#random = random;
	}

	/** An expression with at most `depth` calls inside of each other. */
	make(kind: Kind, columns: readonly Column[], depth: number): string {
		const random = this.#random;
		const same = columns.filter((column) => column.kind === kind);
		if (depth <= 0 || random.once(3)) {
			return same.length > 0 && !random.once(6) ? random.pick(same).sql : random.pick(literals[kind]);
		}
		if (this.subquery && random.once(40)) return this.subquery(kind, true);
		if (random.once(14)) {
			return `if(${this.make("bool", columns, depth - 1)}, ${this.make(kind, columns, depth - 1)}, ${this.make(kind, columns, depth - 1)})`;
		}
		return random.pick(this.#calls(columns, depth - 1)[kind])();
	}

	#calls(columns: readonly Column[], depth: number): Readonly<Record<Kind, readonly (() => string)[]>> {
		const random = this.#random;
		const of = (kind: Kind): string => this.make(kind, columns, depth);
		const any = (): Kind => random.pick(comparable);
		const compared = (): string => {
			const kind = any();
			return `${of(kind)} ${random.pick(["=", "!=", "<", "<=", ">", ">="])} ${of(kind)}`;
		};
		const listed = (): string => {
			const kind = random.pick(["int", "nullable", "string", "word", "date", "rare"] as const);
			const not = random.once(3) ? "NOT " : "";
			if (this.subquery && random.once(4)) return `${of(kind)} ${not}IN ${this.subquery(kind, false)}`;
			const values = literals[kind].filter((value) => !value.startsWith("null"));
			return `${of(kind)} ${not}IN (${values.slice(0, 1 + random.below(values.length)).join(", ")})`;
		};
		return {
			int: [
				() => `(${of("int")} ${random.pick(["+", "-", "*"])} ${of("int")})::int32`,
				() => `(${of("int")} % ${random.pick([2, 3, 10])})::int32`,
				() => `length(${of("string")})::int32`,
				() => `coalesce(${of("nullable")}, ${of("int")})::int32`,
				() => `to_int32(length(${of("array")}))`,
				() => `CASE WHEN ${of("bool")} THEN 1 WHEN ${of("bool")} THEN 2 ELSE 3 END::int32`,
				() => `to_int32(${of("bool")})`,
				() => `abs(${of("int")})::int32`,
				() => `${of("map")}['${random.pick(["a", "1", "x"])}']`,
				() => `to_day_of_month(${of("date")})::int32`,
				() => `array_sum(${of("array")})::int32`,
			],
			nullable: [
				() => `${of("nullable")} + ${of("int")}`,
				() => `null_if(${of("int")}, ${of("int")})`,
				() => `to_int32_or_null(${of("string")})`,
				() => `greatest(${of("nullable")}, ${of("int")})`,
			],
			string: [
				() => `concat(${of("string")}, ${of("string")})`,
				() => `to_string(${of(random.pick(["int", "float", "decimal", "time"] as const))})`,
				() => `upper(${of("string")})`,
				() => `substring(${of("string")}, ${1 + random.below(3)}, ${random.below(3)})`,
				() => `if_null(${of("text")}, ${of("string")})`,
				() => `${of("pair")}.2`,
				() => `array_string_concat(array_map(x -> to_string(x), ${of("array")}), '-')`,
				() => `multi_if(${of("bool")}, ${of("string")}, ${of("bool")}, ${of("string")}, 'none')`,
			],
			text: [() => `null_if(${of("string")}, ${of("string")})`, () => `to_string(${of("nullable")})`, () => `lower(${of("text")})`],
			float: [
				() => `(${of("float")} ${random.pick(["+", "-", "*"])} ${of("int")})`,
				() => `(${of("int")} / ${random.pick([2, 4])})`,
				() => `round(${of("float")}, ${random.below(3)})`,
				() => `to_float64(${of("decimal")})`,
			],
			decimal: [() => `(${of("decimal")} + ${of("decimal")})::decimal(10, 2)`, () => `(${of("decimal")} * 2)::decimal(10, 2)`],
			time: [
				() => `${of("time")} + INTERVAL ${random.pick([1, 5])} ${random.pick(["SECOND", "HOUR", "DAY"])}`,
				() => `to_start_of_hour(${of("time")})`,
				() => `least(${of("time")}, ${of("time")})`,
			],
			date: [() => `to_date(${of("time")})`, () => `to_start_of_month(${of("date")})`, () => `${of("date")} + ${random.below(40)}`],
			array: [
				() => `array_concat(${of("array")}, ${of("array")})`,
				() => `array_reverse(${of("array")})`,
				() => `array_filter(x -> x > ${random.below(3)}, ${of("array")})`,
				() => `array_slice(${of("array")}, 1, ${1 + random.below(3)})`,
				() => `array_map(x -> x + ${of("int")} + 100, ${of("array")})::array(uint64)`,
				() => `array_distinct(${of("array")})`,
				() => `array_sort(x -> -x, ${of("array")})`,
			],
			map: [() => `map_cast(${of("string")}, ${of("int")})`, () => `map_update(${of("map")}, ${of("map")})`],
			pair: [() => `(${of("bool")}::uint8, ${of("string")})`],
			bool: [
				compared,
				compared,
				compared,
				listed,
				() => `(${of("bool")} AND ${of("bool")})`,
				() => `(${of("bool")} OR ${of("bool")})`,
				() => `NOT (${of("bool")})`,
				() => `${of(random.pick(["nullable", "text"] as const))} IS ${random.once(2) ? "NOT " : ""}NULL`,
				() => `${of("int")} BETWEEN ${random.below(3)} AND ${of("int")}`,
				() => `${of("string")} LIKE '${random.pick(["%1%", "a%", "_"])}'`,
				() => `has(${of("array")}, ${random.below(3)})`,
				() => `map_contains(${of("map")}, ${of("string")})`,
				() => `array_exists(x -> x = ${of("int")}, ${of("array")})`,
				() => `empty(${of(random.pick(["string", "array", "map"] as const))})`,
			],
			word: [() => `to_low_cardinality(${of("string")})`, () => `lower(${of("word")})`],
			rare: [() => `to_low_cardinality(${of("text")})`, () => `null_if(${of("word")}, ${of("word")})`],
		};
	}

	/** A call of an aggregate function, and the kind of its result if other expressions can use it. */
	aggregate(columns: readonly Column[]): { sql: string; kind?: Kind } {
		const random = this.#random;
		const of = (kind: Kind): string => this.make(kind, columns, 1);
		const kind = random.pick(comparable);
		const numeric = random.pick(["int", "nullable", "float", "decimal"] as const);
		return random.pick<() => { sql: string; kind?: Kind }>([
			() => ({ sql: "count()::int32", kind: "int" }),
			() => ({ sql: `count(${of(kind)})` }),
			() => ({ sql: `count(DISTINCT ${of(kind)})` }),
			() => ({ sql: `sum(${of(numeric)})` }),
			() => ({ sql: `avg(${of(numeric)})` }),
			() => ({ sql: `${random.pick(["min", "max", "any", "any_last"])}(${of(kind)})`, kind }),
			() => ({ sql: `${random.pick(["arg_min", "arg_max"])}(${of(kind)}, ${of("int")})`, kind }),
			() => ({ sql: `${random.pick(["sum", "count", "avg"])}_if(${of("int")}, ${of("bool")})` }),
			() => ({ sql: `group_array(${of(kind)})` }),
			() => ({ sql: `array_sort(group_uniq_array(${of(kind)}))` }),
			() => ({ sql: `group_array(${1 + random.below(3)})(${of(kind)})` }),
			() => ({ sql: `quantile_exact(${random.pick([0.1, 0.5, 0.9])})(${of("int")})` }),
			() => ({ sql: `sum(${of("int")}) FILTER (WHERE ${of("bool")})` }),
			() => ({ sql: `uniq_exact(${of(kind)}, ${of("int")})` }),
			() => ({ sql: `sum_or_null(${of("int")})` }),
			() => ({ sql: `sum_array(${of("array")})` }),
			() => ({ sql: `min_map(${of("map")})` }),
			() => ({ sql: `count_if(${of("bool")})` }),
			() => ({ sql: `any_if(${of(kind)}, ${of("bool")})`, kind }),
		])();
	}
}
