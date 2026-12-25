import { DbError } from "../../common/errors.ts";
import { cloneNode, columnName, type Expression, type FunctionCall, type Identifier, type SelectQuery } from "../../parser/index.ts";
import { call } from "../tree.ts";
import { isAggregateCall, isWindowCall } from "./collect.ts";
import { functionNamed, type Rewritable, type RewriteContext } from "./context.ts";
import { compareLiterals, wholeOf } from "./literals.ts";
import { aliasOf, literalOf, rewrite, setAlias, type WalkOptions } from "./walk.ts";

/** Simpler and faster forms of aggregate functions. */

/** Neither subqueries nor `ARRAY JOIN` are looked at. */
const outsideArrayJoin: WalkOptions["enter"] = (_, __, place) => place !== "array_join";

/** `count(1)`, `count('a')` and `sum(1)` are `count()`. */
export function optimizeCounts(query: Rewritable): void {
	const change = (node: Expression): Expression => {
		if (node.kind !== "function" || node.args.length !== 1) return node;
		const [argument] = node.args as [Expression];
		if (argument.kind !== "literal") return node;
		const name = node.name.toLowerCase();
		const isCount = name === "count" && argument.value.type !== "null";
		if (isCount || (name === "sum" && argument.value.type === "uint64" && argument.value.value === 1n)) {
			node.name = "count";
			node.args = [];
		}
		return node;
	};
	rewrite(query, change, { bottomUp: true, enter: outsideArrayJoin });
}

const movable: Readonly<Record<string, readonly string[]>> = {
	sum: ["multiply", "divide"],
	min: ["multiply", "divide", "plus", "minus"],
	max: ["multiply", "divide", "plus", "minus"],
	avg: ["multiply", "divide", "plus", "minus"],
};

const opposite: Readonly<Record<string, string>> = { min: "max", max: "min" };

function isNegative(node: Expression): boolean {
	if (node.kind !== "literal") return false;
	const { value } = node;
	if (typeof value !== "object" || !("value" in value) || !/int|float/.test(value.type)) {
		throw new DbError("BAD_TYPE_OF_FIELD", "Unexpected literal type in function");
	}
	const zero = value.type === "float64" ? 0 : 0n;
	return compareLiterals(value, { type: value.type, value: zero } as typeof value) < 0;
}

/** `sum(a * 2)` → `sum(a) * 2`, or nothing if there is no constant to move. */
function moveConstantOut(node: FunctionCall): FunctionCall | undefined {
	const inner = node.args.length === 1 ? node.args[0]! : undefined;
	if (inner?.kind !== "function" || inner.args.length !== 2) return undefined;
	let name = node.name.toLowerCase();
	if (!movable[name]?.includes(inner.name)) return undefined;
	const [left, right] = inner.args as [Expression, Expression];
	const isProduct = inner.name === "multiply" || inner.name === "divide";
	if (right.kind === "literal") {
		if (isProduct && isNegative(right)) name = opposite[name] ?? name;
		return setAlias(call(inner.name, call(name, left), right), aliasOf(node));
	}
	if (left.kind !== "literal" || inner.name === "divide") return undefined;
	if (inner.name === "minus" || (isProduct && isNegative(left))) name = opposite[name] ?? name;
	return setAlias(call(inner.name, left, call(name, right)), aliasOf(node));
}

/** Moves arithmetic with constants out of aggregate functions. */
export function moveArithmeticOut(select: SelectQuery): void {
	const change = (node: Expression): Expression => {
		if (node.kind !== "function" || isWindowCall(node)) return node;
		const moved = moveConstantOut(node);
		if (!moved) return node;
		moved.args[0] = change(moved.args[0]!);
		return moved;
	};
	rewrite(select, change, { bottomUp: true, enter: outsideArrayJoin });
}

/** The places of columns inside of a function, or nothing if the function cannot be moved out of `any`. */
function columnPlaces(node: FunctionCall, context: RewriteContext): [args: Expression[], position: number][] | undefined {
	const places: [Expression[], number][] = [];
	for (const [position, argument] of node.args.entries()) {
		if (argument.kind === "identifier") places.push([node.args, position]);
		else if (argument.kind === "function") {
			if (argument.name === "array_join" || argument.name === "lambda") return undefined;
			if (isWindowCall(argument) || isAggregateCall(argument, context)) return undefined;
			const inner = columnPlaces(argument, context);
			if (!inner) return undefined;
			places.push(...inner);
		}
	}
	return places;
}

/** `any(f(a, g(b)))` → `f(any(a), g(any(b)))` */
export function moveFunctionsOutOfAny(select: SelectQuery, context: RewriteContext): void {
	const rewritten = new Set<Expression>();
	const change = (node: Expression): Expression => {
		if (node.kind !== "function" || isWindowCall(node) || (node.name !== "any" && node.name !== "any_last")) return node;
		const [inner] = node.args;
		if (node.args.length !== 1 || inner?.kind !== "function" || !inner.args.length) return node;
		if (!rewritten.has(node)) {
			const places = columnPlaces(node, context);
			if (!places) return node;
			for (const [args, position] of places) args[position] = call(node.name, args[position]!);
			rewritten.add(node);
		}
		return setAlias(inner, aliasOf(node));
	};
	rewrite(select, change, { bottomUp: true, enter: outsideArrayJoin });
}

/** `sum_if(1, a)` and `sum(if(a, 1, 0))` → `count_if(a)`, `sum(if(a, 0, 1))` → `count_if(NOT a)` */
export function countInsteadOfSum(select: SelectQuery): void {
	const change = (node: Expression): Expression => {
		if (node.kind !== "function" || isWindowCall(node) || !node.args.length) return node;
		const name = node.name.toLowerCase();
		const [first] = node.args as [Expression];
		if (name === "sum_if") {
			if (node.args.length !== 2 || wholeOf(first) !== 1n) return node;
			return setAlias(call("count_if", node.args[1]!), aliasOf(node));
		}
		if (name !== "sum" || first.kind !== "function" || first.name.toLowerCase() !== "if" || first.args.length !== 3) return node;
		const condition = first.args[0]!;
		const values = `${wholeOf(first.args[1])}, ${wholeOf(first.args[2])}`;
		if (values === "1, 0") return setAlias(call("count_if", condition), aliasOf(node));
		if (values === "0, 1") return setAlias(call("count_if", call("not", condition)), aliasOf(node));
		return node;
	};
	rewrite(select, change, { bottomUp: true, enter: outsideArrayJoin });
}

const uniqueFunctions = new Set(["uniq", "uniq_exact", "uniq_hll12", "uniq_combined", "uniq_combined64", "uniq_theta"]);

/**
 * `uniq(negate(a))` → `uniq(a)`. The functions are only known by names that `normalize_function_names` replaces,
 * so this does something only without that setting.
 */
export function removeInjectiveInsideUnique(select: SelectQuery, context: RewriteContext): void {
	const change = (node: Expression): Expression => {
		if (node.kind !== "function" || !uniqueFunctions.has(node.name)) return node;
		node.args = node.args.map((argument) => {
			let result = argument;
			while (result.kind === "function" && result.args.length === 1 && functionNamed(result.name, context).injective)
				result = result.args[0]!;
			return result;
		});
		return node;
	};
	rewrite(select, change, { bottomUp: true });
}

/** True if an expression is made only of the given keys, so that it is the same in all rows of a group. */
export function dependsOnKeysOnly(
	node: Expression,
	keys: ReadonlySet<string>,
	nameOfColumn: (node: Identifier) => string = columnName,
): boolean {
	if (node.kind === "identifier") return keys.has(nameOfColumn(node));
	if (node.kind !== "function" || !node.args.length) return false;
	return keys.has(columnName(node)) || node.args.every((argument) => dependsOnKeysOnly(argument, keys, nameOfColumn));
}

/** `max(a)` → `a` with `GROUP BY a` */
export function removeAggregatesOfKeys(select: SelectQuery, keys: ReadonlySet<string>): void {
	const change = (node: Expression): Expression => {
		if (node.kind !== "function" || !/^(min|max|any|any_last)$/.test(node.name) || !node.args.length) return node;
		if (!node.args.every((argument) => dependsOnKeysOnly(argument, keys))) return node;
		return setAlias(cloneNode(node.args[0]!), aliasOf(node));
	};
	rewrite(select, change, { enter: outsideArrayJoin });
}

/** Functions for one level and whether they take a weight or a determinator. The name for several levels has an `s` after `quantile`. */
const quantiles: Readonly<Record<string, boolean>> = {
	quantile: false,
	quantile_b_float16: false,
	quantile_b_float16_weighted: true,
	quantile_deterministic: true,
	quantile_exact: false,
	quantile_exact_exclusive: false,
	quantile_exact_high: false,
	quantile_exact_inclusive: false,
	quantile_exact_low: false,
	quantile_exact_weighted: true,
	quantile_t_digest: false,
	quantile_t_digest_weighted: true,
	quantile_timing: false,
	quantile_timing_weighted: true,
};

/** `quantile(0.5)(a), quantile(0.9)(a)` → `quantiles(0.5, 0.9)(a)[1], quantiles(0.5, 0.9)(a)[2]`, subqueries included. */
export function fuseQuantiles(select: SelectQuery): void {
	const isQuantile = (node: Rewritable): node is FunctionCall => node.kind === "function" && node.name in quantiles;
	// One node can stand in several places.
	const visits: FunctionCall[] = [];
	const groups = new Map<string, number[]>();
	const collect = (node: Expression): Expression => {
		if (!isQuantile(node)) return node;
		const visit = visits.push(node) - 1;
		if (!node.parameters || node.args.length !== (quantiles[node.name] ? 2 : 1)) return node;
		const names = node.args.map(columnName);
		if (names.some((name) => name.includes(","))) return node;
		const key = `${node.name} ${names.join()}`;
		const group = groups.get(key);
		if (group) group.push(visit);
		else groups.set(key, [visit]);
		return node;
	};
	rewrite(select, collect, { subqueries: true, enter: (_, parent) => !isQuantile(parent) });

	const results: Expression[] = [...visits];
	const done = new Set<Rewritable>();
	for (const group of groups.values()) {
		const nodes = group.map((visit) => visits[visit]!);
		if (nodes.length < 2 || nodes.some(({ parameters }) => parameters!.length !== 1)) continue;
		const [{ name, args }] = nodes as [FunctionCall];
		const fused = call(name.replace("quantile", "quantiles"), ...args);
		fused.parameters = nodes.map(({ parameters }) => parameters![0]!);
		group.forEach((visit, i) => {
			const result = setAlias(call("array_element", fused, literalOf(i + 1)), aliasOf(visits[visit]!));
			results[visit] = result;
			done.add(result);
		});
	}
	if (!done.size) return;
	let visit = 0;
	const change = (node: Expression): Expression => (isQuantile(node) ? results[visit++]! : node);
	rewrite(select, change, { subqueries: true, enter: (_, parent) => !isQuantile(parent) && !done.has(parent) });
}
