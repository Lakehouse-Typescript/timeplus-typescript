import { DbError } from "../../common/errors.ts";
import type { Settings } from "../../common/settings.ts";
import { cloneNode, type Expression, type FunctionCall, type Identifier, type SelectQuery } from "../../parser/ast.ts";
import type { Aliases } from "../tables.ts";
import type { Counters, Rewritable } from "./context.ts";
import { backQuote, backQuoteIfNeeded, columnName, formatNode } from "./text.ts";
import { aliasOf, columnOf, isInOperator, nameOf, type Place, rewrite, sameTree, setAlias, visitChildren } from "./walk.ts";

/** Aliases: collecting them and putting expressions in their place. */

const subqueryPrefix = "_subquery";

export interface CollectAliasesOptions {
	/** Leave out what is inside of subqueries that stand in expressions. */
	readonly skipSubqueries?: boolean;
}

/** Collects the aliases of a query. Subqueries in expressions without one get `_subquery1` and so on. */
export function collectAliases(root: Rewritable, aliases: Aliases, counters: Counters): void {
	function add(node: Expression): void {
		const alias = aliasOf(node);
		if (alias) {
			const other = aliases.get(alias);
			if (other && !sameTree(node, other)) {
				throw new DbError(
					"MULTIPLE_EXPRESSIONS_FOR_ALIAS",
					`Different expressions with the same alias ${backQuoteIfNeeded(alias)}:\n${formatNode(node, true)}\nand\n${formatNode(other, true)}\n`,
				);
			}
			aliases.set(alias, node);
		}
		if (alias.startsWith(subqueryPrefix) && "kind" in node) (node as FunctionCall).preferAlias = true;
	}

	function visit(node: Expression, place?: Place): Expression {
		// Aliases in ARRAY JOIN have a meaning of their own; only what is inside of the expressions counts.
		if (place === "array_join") visitChildren(node, visitor);
		else if (node.kind === "subquery") {
			if (!node.alias) {
				do node.alias = subqueryPrefix + ++counters.subquery;
				while (aliases.has(node.alias));
				aliases.set(node.alias, node);
			} else add(node);
			node.preferAlias = true;
		} else if (node.kind !== "union") {
			visitChildren(node, visitor);
			add(node);
		}
		return node;
	}

	const visitor = { expression: visit };
	if (root.kind !== "select") {
		visit(root);
		return;
	}
	visitChildren(root, visitor);
	for (const item of root.with ?? []) if (item.kind === "with_expression") (item.expression as FunctionCall).preferAlias = true;
}

/** Marks names behind `IN` and in `dict_get` that are tables and not columns. */
export function markTableIdentifiers(root: Rewritable, aliases: Aliases): void {
	rewrite(root, (node) => {
		if (node.kind === "function") {
			const { name, args } = node;
			if (isInOperator(name)) {
				if (args.length !== 2) {
					throw new DbError(
						"NUMBER_OF_ARGUMENTS_DOESNT_MATCH",
						`Wrong number of arguments passed to function in. Expected: 2, passed: ${args.length}`,
					);
				}
				markTable(args, 1, aliases);
			} else if (/^(join_get|dict_get|dict_has$|dict_is_in$)/.test(name)) markTable(args, 0, aliases);
		}
		return node;
	});
}

function markTable(args: Expression[], position: number, aliases: Aliases): void {
	const node = args[position];
	if (node?.kind !== "identifier" || node.parts.length > 2 || aliases.has(nameOf(node))) return;
	args[position] = { kind: "identifier", parts: node.parts, isTable: true };
}

/** Names of the parameters of `(x, y) -> …`. */
export function lambdaParameterNames(node: FunctionCall): string[] {
	if (node.args.length !== 2) throw new DbError("NUMBER_OF_ARGUMENTS_DOESNT_MATCH", "lambda requires two arguments");
	const [parameters] = node.args;
	if (parameters?.kind !== "function" || parameters.name !== "tuple_cast")
		throw new DbError("TYPE_MISMATCH", "First argument of lambda must be a tuple");
	return parameters.args.map((parameter) => {
		if (parameter.kind !== "identifier") throw new DbError("TYPE_MISMATCH", "lambda argument declarations must be identifiers");
		return nameOf(parameter);
	});
}

export interface ReplaceAliasesOptions {
	readonly settings: Settings;
	readonly sourceColumns: ReadonlySet<string>;
	readonly ignoreAlias: boolean;
	readonly allowSelfAliases: boolean;
	readonly keepParameters: boolean;
}

/** Puts expressions in place of their aliases. The same object is used in all places, so that a change in one is a change in all. */
export function replaceAliases<T extends Rewritable>(root: T, aliases: Aliases, options: ReplaceAliasesOptions): T {
	const { settings, sourceColumns } = options;
	const maxDepth = settings.number("max_ast_depth");
	const preferColumns = settings.bool("prefer_column_name_to_alias");
	/** Nodes that are done, and what was put in their place. */
	const finished = new Map<object, Expression>();
	/** Nodes on the way from the root to here. */
	const current = new Set<object>();
	let level = 0;
	/** The nearest alias on the way from the root to here. */
	let currentAlias = "";

	/** Runs `work` some levels further down. */
	function deeper(levels: number, work: () => void): void {
		if (level + levels - 1 > maxDepth) throw new DbError("TOO_DEEP_AST", `Normalized AST is too deep. Maximum: ${maxDepth}`);
		level += levels;
		work();
		level -= levels;
	}

	function replaceIdentifier(node: Identifier): Expression {
		if (node.isTable) return node;
		const name = nameOf(node);
		if (preferColumns && sourceColumns.has(name)) return node;
		if (!options.allowSelfAliases && currentAlias === name) {
			throw new DbError("CYCLIC_ALIASES", `Self referencing of ${backQuote(currentAlias)} to ${backQuote(name)}. Cyclic alias`);
		}
		const target = aliases.get(name);
		// `column + 1 AS column` does not mean itself.
		if (!target || currentAlias === name || node.membership !== undefined) return node;
		const targetName = columnOf(target);
		const targetAlias = aliasOf(target) || columnName(target);
		const ownAlias = aliasOf(node);
		if (current.has(target) || (name === targetAlias && targetName !== undefined && ownAlias === targetName)) {
			throw new DbError("CYCLIC_ALIASES", "Cyclic aliases");
		}
		if (!ownAlias || ownAlias === targetAlias) return target;
		// `a AS b` where a is an alias itself.
		return targetName === name ? node : setAlias(cloneNode(target), ownAlias);
	}

	function visitCall(node: FunctionCall): void {
		if (node.args.some((argument) => argument.kind === "union")) {
			if (node.name !== "view") {
				throw new DbError("BAD_ARGUMENTS", "Query argument can only be used in the `view` TableFunction");
			}
			return;
		}
		const isLambda = node.name === "lambda";
		const hidden: [string, Expression][] = [];
		if (isLambda) {
			for (const name of lambdaParameterNames(node)) {
				const target = aliases.get(name);
				if (!target) continue;
				hidden.push([name, target]);
				aliases.delete(name);
			}
		}
		for (let i = isLambda ? 1 : 0; i < node.args.length; i++) node.args[i] = visit(node.args[i]!);
		if (node.window) deeper(1, () => visitChildren({ kind: "function", name: "", args: [], window: node.window! }, { expression: visit }));
		for (const [name, target] of hidden) aliases.set(name, target);
	}

	function visit(initial: Expression): Expression {
		const done = finished.get(initial);
		if (done) return done;
		if (level > maxDepth) throw new DbError("TOO_DEEP_AST", `Normalized AST is too deep. Maximum: ${maxDepth}`);
		level++;
		const outerAlias = currentAlias;
		current.add(initial);
		currentAlias = aliasOf(initial) || currentAlias;

		let node = initial;
		if (node.kind === "identifier") node = replaceIdentifier(node);
		else if (node.kind === "parameter") {
			if (!options.keepParameters) {
				throw new DbError("UNKNOWN_QUERY_PARAMETER", `Query parameter ${backQuote(node.name)} was not set`);
			}
		} else if (node.kind === "function" && node.parameters) {
			for (let i = 0; i < node.parameters.length; i++) node.parameters[i] = visit(node.parameters[i]!);
		}

		// What was put in place may be an alias again.
		if (node !== initial) node = visit(node);
		else if (node.kind === "function") visitCall(node);
		else if (node.kind === "columns") visitChildren(node, { expression: visit });

		current.delete(initial);
		current.delete(node);
		if (options.ignoreAlias) setAlias(node, "");
		finished.set(initial, node);
		currentAlias = outerAlias;
		level--;
		return node;
	}

	function visitSelect(select: SelectQuery): void {
		// Levels are counted as in Proton, where the lists of a query are nodes too.
		const levels: Partial<Record<Place, number>> = {
			from: 3,
			array_join: 4,
			prewhere: 1,
			where: 1,
			having: 1,
			orderBy: 3,
			limit: 1,
			windows: 3,
		};
		visitChildren(select, {
			expression(node, place) {
				if (place === "interpolate") return node;
				let result = node;
				deeper(levels[place!] ?? 2, () => {
					result = visit(node);
				});
				return result;
			},
		});
	}

	let result: Rewritable = root;
	if (result.kind === "select") visitSelect(result);
	else result = visit(result);
	checkSize(result, settings.number("max_expanded_ast_elements"));
	return result as T;
}

/** Counts each node once, however often it is used. */
function checkSize(root: Rewritable, limit: number): void {
	const seen = new Set<object>();
	let size = 1;
	const visit = (node: Expression): Expression => {
		if (seen.has(node)) return node;
		seen.add(node);
		// The list of arguments is a node in Proton.
		size += node.kind === "function" ? 2 : 1;
		if (size > limit) {
			throw new DbError("TOO_BIG_AST", `AST is too big. Maximum: ${limit}: (after expansion of aliases)`);
		}
		visitChildren(node, { expression: visit });
		return node;
	};
	visitChildren(root, { expression: visit });
}
