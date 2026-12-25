import { DbError } from "../common/errors.ts";
import type { Settings } from "../common/settings.ts";
import type { Expression, FunctionCall, Identifier, Literal } from "../parser/ast.ts";
import { aliasOrColumnName, columnName, formatNode } from "../parser/index.ts";
import type { AsofInequality } from "../processors/descriptions.ts";
import { hasColumn } from "./rewrite/names.ts";
import { rewrite, treeKey } from "./rewrite/walk.ts";
import type { TableJoin } from "./table-join.ts";
import type { Aliases, TableColumns } from "./tables.ts";

/** Taking `ON` and `USING` apart into pairs of keys and conditions on one side. */

type Side = "left" | "right" | "unknown" | "none";

// What cannot be found is taken as left, as it can come from `ARRAY JOIN … AS …`.
const isLeft = (side: Side): boolean => side === "left" || side === "unknown";

const inequalities: ReadonlyMap<string, AsofInequality> = new Map([
	["less", "less"],
	["greater", "greater"],
	["less_or_equals", "less_or_equals"],
	["greater_or_equals", "greater_or_equals"],
]);

const reversed: Record<AsofInequality, AsofInequality> = {
	less: "greater",
	greater: "less",
	less_or_equals: "greater_or_equals",
	greater_or_equals: "less_or_equals",
};

const invalid = (message: string): never => {
	throw new DbError("INVALID_JOIN_ON_EXPRESSION", message);
};

const text = (node: Expression): string => formatNode(node, { multiline: true });

/** `to_interval_second(2)` → 2 times the factor of its unit */
function intervalOf(node: Expression, units: Readonly<Record<string, number>>): number | undefined {
	if (node.kind !== "function" || !(node.name in units)) return undefined;
	const [argument] = node.args;
	const value = argument?.kind === "literal" ? integerOf(argument) : undefined;
	return value === undefined ? undefined : value * units[node.name]!;
}

function integerOf({ value }: Literal): number | undefined {
	return value.type === "uint64" || value.type === "int64" ? Number(value.value) : undefined;
}

class KeyCollector {
	readonly #join: TableJoin;
	readonly #left: TableColumns;
	readonly #right: TableColumns;
	readonly #aliases: Aliases;
	readonly #isAsof: boolean;

	#asof: { left: Expression; right: Expression } | undefined;
	#alignment: { left: Expression; right: Expression } | undefined;
	/** For ranges given as two inequalities: what they compare, and whether the left table comes first in it. */
	#range: { expression: Expression; leftFirst: boolean; factor: number } | undefined;
	#rangeIsDone = false;

	constructor(join: TableJoin, tables: readonly TableColumns[], aliases: Aliases) {
		this.#join = join;
		this.#left = tables[0]!;
		this.#right = tables[1]!;
		this.#aliases = aliases;
		this.#isAsof = join.strictness === "asof";
	}

	get rangeIsDone(): boolean {
		return this.#rangeIsDone;
	}

	finishAsof(): void {
		if (!this.#asof) throw new DbError("INVALID_JOIN_ON_EXPRESSION", "No inequality in ASOF JOIN ON section.");
		this.#join.addOnKeys(this.#asof.left, this.#asof.right);
	}

	finishAlignment(): void {
		if (!this.#alignment) return;
		this.#join.alignment = { left: columnName(this.#alignment.left), right: aliasOrColumnName(this.#alignment.right) };
	}

	visit(node: Expression): void {
		if (node.kind === "identifier") {
			const side = this.#sideOf(node, false);
			if (side === "unknown") invalid(`Unexpected identifier '${columnName(node)}' in JOIN ON section`);
			this.#join.addCondition(node, isLeft(side));
		} else if (node.kind === "function") this.#visitFunction(node);
	}

	#visitFunction(node: FunctionCall): void {
		if (node.name === "and") {
			for (const part of node.args) this.visit(part);
			return;
		}
		if (node.name === "date_diff_within" || node.name === "lag_behind") {
			if (node.name === "lag_behind") this.#visitLagBehind(node);
			else this.#visitDateDiffWithin(node);
			return;
		}

		const inequality = inequalities.get(node.name);
		if ((node.name === "equals" || inequality) && node.args.length !== 2)
			throw new DbError("SYNTAX_ERROR", `Function ${node.name} takes two arguments, got '${text(node)}' instead`);

		if (node.name === "equals") {
			const [left, right] = node.args as [Expression, Expression];
			const sides = [this.#sideOf(left, true), this.#sideOf(right, true)] as const;
			if (sides[0] === sides[1]) {
				if (sides[0] === "unknown") {
					throw new DbError("AMBIGUOUS_COLUMN_NAME", `Ambiguous column in expression '${text(node)}' in JOIN ON section`);
				}
				this.#join.addCondition(node, isLeft(sides[0]));
				return;
			}
			if (sides[0] !== "none" && sides[1] !== "none") {
				if (isLeft(sides[0]) && sides[1] === "right") this.#join.addOnKeys(left, right);
				else if (sides[0] === "right" && isLeft(sides[1])) this.#join.addOnKeys(right, left);
				else invalid("Cannot detect left and right JOIN keys. JOIN ON section is ambiguous.");
				return;
			}
		}

		const side = this.#sideOf(node, false);
		if (side !== "unknown") {
			this.#join.addCondition(node, isLeft(side));
			return;
		}
		if (node.name === "minus" || node.name === "date_diff") return;
		if (this.#visitRange(node, inequality)) return;
		if (this.#isAsof && inequality) {
			if (this.#asof) invalid(`ASOF JOIN expects exactly one inequality in ON section. Unexpected '${text(node)}'`);
			this.#setAsof(node.args[0]!, node.args[1]!, inequality);
			return;
		}
		invalid(`Unsupported JOIN ON conditions. Unexpected '${text(node)}'`);
	}

	/** Returns whether the first expression is the one of the left table. */
	#setAsof(first: Expression, second: Expression, inequality: AsofInequality | "range"): boolean {
		const sides = [this.#sideOf(first, true), this.#sideOf(second, true)] as const;
		const leftFirst = isLeft(sides[0]) && sides[1] === "right";
		if (!leftFirst && !(sides[0] === "right" && isLeft(sides[1]))) {
			invalid(
				`Expressions ${text(first)} and ${text(second)} are from the same stream but from different arguments of equal function in ASOF JOIN`,
			);
		}
		this.#asof = leftFirst ? { left: first, right: second } : { left: second, right: first };
		this.#join.asofInequality = inequality === "range" || leftFirst ? inequality : reversed[inequality];
		return leftFirst;
	}

	/** `date_diff_within(2m, a.time, b.time)` */
	#visitDateDiffWithin(node: FunctionCall): void {
		const { name, args } = node;
		if (args.length !== 3) throw new DbError("SYNTAX_ERROR", `Function ${name} takes 3 arguments, but got '${text(node)}' instead`);
		if (args[0]!.kind !== "function") {
			throw new DbError(
				"SYNTAX_ERROR",
				`First argument of function ${name} shall be a time interval (examples, 1s, 2m etc), but got '${text(node)}' instead`,
			);
		}
		const range = intervalOf(args[0]!, { to_interval_second: 1, to_interval_minute: 60 });
		if (range === undefined) {
			throw new DbError(
				"NOT_IMPLEMENTED",
				`First argument of function ${name} only supports second or minute time interval (examples, 1s, 2m etc), but got '${text(node)}' instead`,
			);
		}
		if (range <= 0) {
			throw new DbError(
				"BAD_QUERY_PARAMETER",
				`First argument of function ${name} shall be positive second or minute time interval (examples, 1s, 2m etc), but got '${text(node)}' instead`,
			);
		}
		if (this.#asof) invalid(`Multiple range joins are detected in ON section. Unexpected '${text(node)}'`);
		this.#setAsof(args[1]!, args[2]!, "range");
		Object.assign(this.#join.range, {
			type: "interval",
			lower: -range,
			upper: range,
			lowerInequality: "greater_or_equals",
			upperInequality: "less_or_equals",
		});
		this.#rangeIsDone = true;
	}

	/** One end of a range: `a.x - b.x < 10` or `date_diff('second', a.t, b.t) >= -5`, or the same with the number first. */
	#visitRange(node: FunctionCall, written: AsofInequality | undefined): boolean {
		const [left, right] = node.args;
		if (!left || !right) return false;
		const literal = left.kind === "literal" ? left : right.kind === "literal" ? right : undefined;
		if (!literal || (left.kind === "literal" && right.kind === "literal")) return false;
		const expression = literal === left ? right : left;
		const isSecond = this.#asof !== undefined;
		if (isSecond) {
			if (this.#rangeIsDone) throw new DbError("SYNTAX_ERROR", "Found more than 2 unequal expressions in `ON` join clause for range join.");
			if (treeKey(this.#range?.expression) !== treeKey(expression)) {
				throw new DbError(
					"SYNTAX_ERROR",
					`Range join requires same function expression in ON clause, but got two different expressions: '${this.#range ? text(this.#range.expression) : ""}', '${text(expression)}'`,
				);
			}
		}
		const value = integerOf(literal);
		if (value === undefined) {
			throw new DbError("BAD_QUERY_PARAMETER", `Range join only supports integral range, but got ${literal.value.type}`);
		}
		const { leftFirst, factor } = this.#range ?? this.#compared(expression);
		if (!written) return false;
		this.#range ??= { expression, leftFirst, factor };
		// Brought into the form `left - right <inequality> bound`.
		const literalFirst = literal === left;
		const inequality = literalFirst === leftFirst ? reversed[written] : written;
		const bound = leftFirst ? value * factor : -value * factor;
		const range = this.#join.range;
		if (inequality === "greater" || inequality === "greater_or_equals") {
			range.lower = bound;
			range.lowerInequality = inequality;
		} else {
			range.upper = bound;
			range.upperInequality = inequality;
		}
		if (isSecond) this.#rangeIsDone = true;
		return true;
	}

	#compared(expression: Expression): { expression: Expression; leftFirst: boolean; factor: number } {
		if (expression.kind !== "function") throw new DbError("BAD_QUERY_PARAMETER", "Bad range join");
		const { name, args } = expression;
		if (name === "minus") {
			const leftFirst = this.#setAsof(args[0]!, args[1]!, "range");
			this.#join.range.type = "integer";
			return { expression, leftFirst, factor: 1 };
		}
		if (name !== "date_diff") {
			throw new DbError("NOT_IMPLEMENTED", `Function ${name} is not supported in stream to stream join clause`);
		}
		if (args.length !== 3) throw new DbError("SYNTAX_ERROR", `Function ${name} requires 3 arguments, got '${text(expression)}'`);
		const [unit] = args;
		if (unit?.kind !== "literal" || unit.value.type !== "string") {
			throw new DbError(
				"SYNTAX_ERROR",
				`Function ${name} requires first argument as unit string : second, minute etc, got '${text(expression)}'`,
			);
		}
		if (unit.value.value !== "second" && unit.value.value !== "minute") {
			throw new DbError(
				"NOT_IMPLEMENTED",
				`First argument of function ${name} only supports second or minute, but got '${text(expression)}' instead`,
			);
		}
		const leftFirst = this.#setAsof(args[1]!, args[2]!, "range");
		this.#join.range.type = "interval";
		return { expression, leftFirst, factor: unit.value.value === "minute" ? 60 : 1 };
	}

	/** `lag_behind(20ms)` or `lag_behind(20ms, a.t, b.t)`: no condition but a rule for when the streams are joined. */
	#visitLagBehind(node: FunctionCall): void {
		const { name, args } = node;
		if (args.length !== 1 && args.length !== 3)
			throw new DbError("SYNTAX_ERROR", `Function ${name} takes 1 or 3 arguments, but got '${text(node)}' instead`);
		if (args[0]!.kind !== "function") {
			throw new DbError(
				"SYNTAX_ERROR",
				`First argument of function ${name} shall be a time interval (examples, 1ms, 2s, 3m etc), but got '${text(node)}' instead`,
			);
		}
		const lag = intervalOf(args[0]!, { to_interval_millisecond: 1, to_interval_second: 1000, to_interval_minute: 60_000 });
		if (lag === undefined) {
			throw new DbError(
				"NOT_IMPLEMENTED",
				`First argument of function ${name} only supports millsecond, second or minute time interval (examples, 1ms, 1s, 2m etc), but got '${text(node)}' instead`,
			);
		}
		if (args.length === 1) {
			this.#setLag(lag);
			return;
		}
		if (lag <= 0) {
			throw new DbError(
				"BAD_QUERY_PARAMETER",
				`First argument of function ${name} shall be positive time time interval (examples, 1ms, 2s, 3m etc), but got '${text(node)}' instead`,
			);
		}
		const [, first, second] = args as [Expression, Expression, Expression];
		const sides = [this.#sideOf(first, true), this.#sideOf(second, true)] as const;
		if (this.#alignment) invalid("Multiple `lag_behind()` are detected in ON section");
		if (isLeft(sides[0]) && sides[1] === "right") {
			this.#alignment = { left: first, right: second };
			this.#setLag(lag);
		} else if (sides[0] === "right" && isLeft(sides[1])) {
			this.#alignment = { left: second, right: first };
			this.#setLag(-lag);
		} else {
			invalid(
				`Expressions ${text(first)} and ${text(second)} are from the same stream but from different arguments of equal function in \`lag_behind()\` function`,
			);
		}
	}

	#setLag(lag: number): void {
		if (this.#join.lag) invalid("Multiple `lag_behind()` are detected in ON section");
		this.#join.lag = lag;
	}

	/** The table that all columns of an expression belong to. */
	#sideOf(node: Expression, throwIfMixed: boolean): Side {
		const identifiers: Identifier[] = [];
		const collect = (child: Expression): Expression => {
			if (child.kind === "identifier") {
				if (!child.isTable) identifiers.push(child);
			} else if (child.kind === "function" && child.name === "array_join") {
				invalid(`Not allowed function in JOIN ON. Unexpected '${text(child)}'`);
			}
			return child;
		};
		// Columns inside of subqueries count too, whatever table they are of.
		rewrite(node, collect, { subqueries: true });
		if (identifiers.length === 0) return "none";
		let result: Side = "unknown";
		let first = identifiers[0]!;
		for (const written of identifiers) {
			const found = this.#unrollAliases(written);
			if (!found) continue;
			const side = this.#sideOfColumn(found);
			if (side === "unknown") continue;
			if (result === "unknown") {
				result = side;
				first = written;
			} else if (side !== result) {
				if (!throwIfMixed) return "unknown";
				invalid(
					`Invalid columns in JOIN ON section. Columns ${aliasOrColumnName(first)} and ${aliasOrColumnName(written)} are from different tables.`,
				);
			}
		}
		return result;
	}

	#sideOfColumn(node: Identifier): Side {
		if (node.membership === 0) return "left";
		if (node.membership === 1) return "right";
		const name = columnName(node);
		if (node.membership !== undefined) throw new DbError("AMBIGUOUS_COLUMN_NAME", `Position of identifier ${name} can't be deteminated.`);
		const inLeft = hasColumn(this.#left, name);
		const inRight = hasColumn(this.#right, name);
		if (inLeft && inRight) throw new DbError("AMBIGUOUS_COLUMN_NAME", `Column '${name}' is ambiguous`);
		return inLeft ? "left" : inRight ? "right" : "unknown";
	}

	#unrollAliases(node: Identifier): Identifier | undefined {
		let current = node;
		for (let attempts = 0; current.parts.length === 1 && current.membership === undefined; attempts++) {
			const next = this.#aliases.get(current.parts[0]!);
			if (!next || next === current) return current;
			if (next.kind !== "identifier") return undefined;
			if (attempts > 100) throw new DbError("LOGICAL_ERROR", `Cannot unroll aliases for '${columnName(node)}'`);
			current = next;
		}
		return current;
	}
}

function checkRange({ range }: TableJoin, maxRange: number): void {
	const { type, lower, upper, lowerInequality, upperInequality } = range;
	const refuse = (message: string): never => {
		throw new DbError("SYNTAX_ERROR", message);
	};
	if (type === "none") throw new DbError("LOGICAL_ERROR", "Range join is not correctly setup");
	if (lower > 0) refuse(`Range join requires left bound of the range is less than or equal to zero, but got lower_bound=${lower}`);
	if (upper < 0) refuse(`Range join requires right bound of the range is greater than or equal to zero, but got upper_bound=${upper}`);
	if (lower >= upper) {
		refuse(
			`Range join requires upper bound of the range is bigger than the lower bound, but got lower_bound=${lower}, upper_bound=${upper}`,
		);
	}
	if (upper - lower > maxRange) {
		refuse(
			`The join range (${lower}, ${upper}) is too big. If two streams have big difference in timestamps. ` +
				"Consider adjust the timestamp of one of the stream by doing timestamp subtraction / addition and then do join. " +
				"For example: ... AND date_diff_within(2m, left_time_col, date_add(right_time_col, 2h))",
		);
	}
	if (!lowerInequality.startsWith("greater")) refuse("Range join requires lower bound of inequality shall be '>' or '>='");
	if (!upperInequality.startsWith("less")) refuse("Range join requires upper bound of inequality shall be '<' or '<='");
}

/**
 * Finds the keys of a join. `conditionValue` says of `ON` without keys if it is always true or always false; it gives nothing
 * if that cannot be told.
 */
export function collectJoinKeys(
	join: TableJoin,
	{ using, on }: { using?: Expression[]; on?: Expression },
	tables: readonly TableColumns[],
	aliases: Aliases,
	settings: Settings,
	conditionValue: (on: Expression) => boolean | undefined,
): void {
	if (using) {
		join.addClause();
		for (const key of using) join.addUsingKey(key);
		return;
	}
	if (!on) return;
	const collector = new KeyCollector(join, tables, aliases);
	for (const alternative of on.kind === "function" && on.name === "or" ? on.args : [on]) {
		join.addClause();
		collector.visit(alternative);
	}
	const isRange = join.asofInequality === "range";
	if (isRange) {
		if (!collector.rangeIsDone) {
			throw new DbError(
				"SYNTAX_ERROR",
				"Range join requires specifying a range on join clause, but only lower bound or upper bound of a range is specified",
			);
		}
		checkRange(join, settings.number("max_join_range"));
		join.range.maxBuckets = settings.number("keep_range_join_max_buckets");
	}
	if (join.lag) collector.finishAlignment();

	const isAsof = isRange || join.strictness === "asof";
	if (join.clauses.every(({ leftKeys }) => leftKeys.length === 0)) {
		if (isAsof) invalid(`ASOF or Range join requires at least one 'equal' join key in JOIN ON section: ${text(on)}`);
		if (join.joinTable) {
			const names = join.joinedColumns.map(({ name }) => join.originalName(name));
			throw new DbError("INCOMPATIBLE_TYPE_OF_JOIN", `StorageJoin keys should match JOIN keys, expected JOIN ON [${names.join(", ")}]`);
		}
		const value = conditionValue(on);
		if (value === undefined) invalid(`Cannot get JOIN keys from JOIN ON section: ${text(on)}`);
		if (!join.isEnabled("hash")) {
			throw new DbError("NOT_IMPLEMENTED", `JOIN ON constant (${text(on)}) supported only with join algorithm 'hash'`);
		}
		join.on = false;
		if (value) join.resetToCross();
		else join.resetKeys();
		return;
	}
	if (join.clauses.some(({ leftKeys }) => leftKeys.length === 0)) {
		invalid(`Cannot get JOIN keys from JOIN ON section: '${text(on)}'`);
	}
	if (isAsof) {
		if (join.clauses.length > 1) {
			throw new DbError("NOT_IMPLEMENTED", "ASOF join doesn't support multiple ORs for keys in JOIN ON section");
		}
		collector.finishAsof();
	}
	if (join.clauses.length > 1 && !join.isEnabled("hash")) {
		throw new DbError("NOT_IMPLEMENTED", "Only `hash` join supports multiple ORs for keys in JOIN ON section");
	}
}
