import { DbError } from "../../common/errors.ts";
import { cloneNode, type Expression, type FunctionCall, type LiteralValue, type SelectQuery } from "../../parser/index.ts";
import type { Aliases } from "../tables.ts";
import { call } from "../tree.ts";
import type { Rewritable, RewriteContext } from "./context.ts";
import { compareLiterals, treeHash, wholeOf } from "./literals.ts";
import { aliasOf, rewrite, setAlias } from "./walk.ts";

/** Simpler forms of `if` and `or`. */

/** The value of a condition such as `1`, `_cast(1, 'uint8')` or `to_uint8(1)`. */
function constantCondition(node: Expression): boolean | undefined {
	const value = wholeOf(node);
	if (value !== undefined) return value !== 0n;
	if (node.kind !== "function") return undefined;
	const { name, args } = node;
	if (name === "cast" || name === "_cast") {
		if (args.length !== 2) throw new DbError("NUMBER_OF_ARGUMENTS_DOESNT_MATCH", "Function CAST must have exactly two arguments");
		const type = args[1]!;
		if (type.kind !== "literal" || type.value.type !== "string") return undefined;
		return ["uint8", "nullable(uint8)"].includes(type.value.value) ? constantCondition(args[0]!) : undefined;
	}
	if (name === "to_uint8" || name === "to_int8" || name === "identity") {
		if (args.length !== 1) {
			throw new DbError("NUMBER_OF_ARGUMENTS_DOESNT_MATCH", `Function ${name} must have exactly two arguments`);
		}
		return constantCondition(args[0]!);
	}
	return undefined;
}

/** `if(1, a, b)` → `a` */
function chooseBranches<T extends Rewritable>(query: T, aliases: Aliases): T {
	const change = (node: Expression): Expression => {
		if (node.kind !== "function" || node.name !== "if") return node;
		if (node.args.length !== 3) {
			throw new DbError(
				"NUMBER_OF_ARGUMENTS_DOESNT_MATCH",
				`Wrong number of arguments for function 'if' (${node.args.length} instead of 3)`,
			);
		}
		const [condition, then, otherwise] = node.args as [Expression, Expression, Expression];
		const value = constantCondition(condition);
		if (value === undefined) return node;
		const branch = value ? then : otherwise;
		const alias = aliasOf(node);
		// The branch may be used under its own name somewhere else.
		const result = setAlias(aliasOf(branch) ? cloneNode(branch) : branch, alias);
		if (alias && aliases.get(alias) === node) aliases.set(alias, result);
		return result;
	};
	// Only what is below the root is looked at.
	return rewrite(query, (node) => (node === query ? node : change(node)), { bottomUp: true, subqueries: true });
}

/** The branches of `if(a, b, if(c, d, e))` as arguments of `multi_if`. */
function branches(node: FunctionCall): Expression[] {
	if (node.args.length !== 3) {
		throw new DbError("NUMBER_OF_ARGUMENTS_DOESNT_MATCH", `Wrong number of arguments for function 'if' (${node.args.length} instead of 3)`);
	}
	const [condition, then, otherwise] = node.args as [Expression, Expression, Expression];
	return otherwise.kind === "function" && otherwise.name === "if"
		? [condition, then, ...branches(otherwise)]
		: [condition, then, otherwise];
}

function joinBranches<T extends Rewritable>(query: T): T {
	const joined = new Set<Rewritable>();
	const change = (node: Expression): Expression => {
		if (node === query || node.kind !== "function" || node.name !== "if" || node.args.length !== 3) return node;
		const otherwise = node.args[2]!;
		if (otherwise.kind !== "function" || otherwise.name !== "if") return node;
		node.args = branches(node);
		node.name = "multi_if";
		joined.add(node);
		return node;
	};
	return rewrite(query, change, { subqueries: true, enter: (_, parent) => !joined.has(parent) });
}

/** Takes the branch of an `if` with a constant condition; joins chains of `if` if `optimize_if_chain_to_multiif` is set. */
export function optimizeConditions<T extends Rewritable>(query: T, aliases: Aliases, context: RewriteContext): T {
	const result = chooseBranches(query, aliases);
	return context.settings.bool("optimize_if_chain_to_multiif") ? joinBranches(result) : result;
}

interface Equalities {
	readonly left: Expression;
	readonly hash: bigint;
	readonly nodes: Expression[];
	readonly values: LiteralValue[];
}

/** The parts of `a = 1 OR a = 2 OR b = 3 OR …`, by what is on the left. */
function equalitiesOf(node: FunctionCall): Equalities[] {
	const groups = new Map<bigint, Equalities>();
	for (const child of node.args) {
		if (child.kind !== "function" || child.name !== "equals" || child.args.length !== 2) continue;
		const [left, right] = child.args as [Expression, Expression];
		if (right.kind !== "literal") continue;
		const hash = treeHash(left);
		let group = groups.get(hash);
		if (!group) groups.set(hash, (group = { left, hash, nodes: [], values: [] }));
		group.nodes.push(child);
		group.values.push(right.value);
	}
	return [...groups.values()].sort((a, b) => (a.hash < b.hash ? -1 : 1));
}

/** `a = 1 OR a = 2 OR a = 3` → `a IN (1, 2, 3)`, for `optimize_min_equality_disjunction_chain_length` or more values of one type. */
export function optimizeLogicalExpressions(select: SelectQuery, context: RewriteContext): void {
	const minLength = context.settings.number("optimize_min_equality_disjunction_chain_length");
	const seen = new Set<Rewritable>();
	const joinConditions = new Set<Expression>();
	for (const element of select.from ?? []) if (element.kind === "table" && element.join?.on) joinConditions.add(element.join.on);

	const change = (node: Expression): Expression => {
		if (node.kind !== "function" || node.name !== "or") return node;
		const groups = equalitiesOf(node);
		if (!groups.length) return node;
		seen.add(node);
		const removed = new Set<Expression>();
		const added: Expression[] = [];
		for (const { left, nodes, values } of groups) {
			if (nodes.length < minLength || values.some(({ type }) => type !== values[0]!.type)) continue;
			for (const equality of nodes) removed.add(equality);
			const tuple: Expression = { kind: "literal", value: { type: "tuple", value: values.sort(compareLiterals) } };
			added.push(setAlias(call("in", left, tuple), aliasOf(node)));
		}
		if (!added.length) return node;
		node.args = [...node.args.filter((child) => !removed.has(child)), ...added];
		// Proton forgets to take the function away if it is all there is behind `ON`.
		return node.args.length === 1 && !joinConditions.has(node) ? node.args[0]! : node;
	};
	rewrite(select, change, { enter: (_, parent) => !seen.has(parent) });
}
