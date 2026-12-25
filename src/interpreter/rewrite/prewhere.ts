import { aliasOrColumnName, cloneNode, columnNameWithoutAlias, type Expression, type SelectQuery } from "../../parser/index.ts";
import type { ColumnSize, TableMetadata } from "../../storage/table.ts";
import { valueToLiteral } from "../literal.ts";
import { call } from "../tree.ts";
import type { Constant, RewriteContext } from "./context.ts";
import { identifiersOf } from "./names.ts";

export interface PrewhereOptions {
	readonly metadata: TableMetadata;
	readonly columnSizes: ReadonlyMap<string, ColumnSize>;
	/** Names of the columns that the query reads. */
	readonly queriedColumns: readonly string[];
	/** Columns that may be used in `PREWHERE`; absent if all may. */
	readonly supportedColumns?: ReadonlySet<string> | undefined;
}

interface Condition {
	readonly node: Expression;
	readonly columns: ReadonlySet<string>;
	/** Compressed bytes of the columns. */
	readonly size: number;
	readonly canMove: boolean;
	/** It is likely that few rows meet the condition. */
	readonly isGood: boolean;
}

/** `x = N` is taken for a condition that few rows meet if N is not as small as this. */
const commonValue = 2;

const neverMoved = new Set(["array_join", "global_in", "global_not_in", "index_hint"]);

class PrewhereOptimizer {
	readonly #options: PrewhereOptions;
	readonly #context: RewriteContext;
	readonly #tableColumns: ReadonlySet<string>;
	readonly #sortingKey: ReadonlySet<string>;
	readonly #arrayJoined: ReadonlySet<string>;
	readonly #isFinal: boolean;
	readonly #constants = new Map<Expression, Constant | undefined>();

	constructor(select: SelectQuery, options: PrewhereOptions, context: RewriteContext) {
		this.#options = options;
		this.#context = context;
		this.#tableColumns = new Set(options.metadata.columns.physical.map(({ name }) => name));
		this.#sortingKey = new Set(options.metadata.sortingKey?.names);
		const arrayJoin = select.from?.find((element) => element.kind === "array_join");
		this.#arrayJoined = new Set(arrayJoin?.expressions.map(aliasOrColumnName));
		const [first] = select.from ?? [];
		this.#isFinal = first?.kind === "table" && first.table.final === true;
	}

	/** The value of an expression that is the same for all rows. */
	#constant(node: Expression): Constant | undefined {
		if (node.kind !== "literal" && node.kind !== "function") return undefined;
		if (!this.#constants.has(node)) {
			let value: Constant | undefined;
			if (!identifiersOf(node).length) {
				try {
					value = this.#context.evaluate(node);
				} catch {
					// It is not constant.
				}
			}
			this.#constants.set(node, value);
		}
		return this.#constants.get(node);
	}

	/** Adds the columns of an expression to `found`. Gives back false if it needs something that is no column of the table. */
	#collectColumns(node: Expression, found: Set<string>): boolean {
		if (this.#constant(node)) return true;
		if (node.kind === "function") return node.args.filter((argument) => !this.#collectColumns(argument, found)).length === 0;
		const name = columnNameWithoutAlias(node);
		if (!this.#tableColumns.has(name)) return false;
		found.add(name);
		return true;
	}

	#isForbidden(node: Expression): boolean {
		if (node.kind === "function") return neverMoved.has(node.name) || node.args.some((argument) => this.#isForbidden(argument));
		const name = columnNameWithoutAlias(node);
		if (this.#arrayJoined.has(name) || this.#arrayJoined.has(name.split(".", 1)[0]!)) return true;
		return this.#isFinal && this.#tableColumns.has(name) && !this.#sortingKey.has(name);
	}

	#isOverSortingKey(node: Expression): boolean {
		if (node.kind !== "function") return this.#constant(node) !== undefined || this.#sortingKey.has(columnNameWithoutAlias(node));
		return node.args.every(
			(argument) => this.#constant(argument) || this.#sortingKey.has(columnNameWithoutAlias(argument)) || this.#isOverSortingKey(argument),
		);
	}

	#isGood(node: Expression): boolean {
		if (node.kind !== "function" || node.name !== "equals" || node.args.length !== 2) return false;
		const [left, right] = node.args as [Expression, Expression];
		const isColumn = (side: Expression) => this.#tableColumns.has(columnNameWithoutAlias(side));
		const constant = (isColumn(left) && this.#constant(right)) || (isColumn(right) && this.#constant(left));
		const literal = constant ? valueToLiteral(constant.value, constant.type) : undefined;
		if (literal?.type === "uint64" || literal?.type === "int64") return literal.value > commonValue || literal.value < -commonValue;
		return literal?.type === "float64" && literal.value !== commonValue && !Number.isNaN(literal.value);
	}

	#describe(node: Expression): Condition {
		const { columnSizes, queriedColumns, supportedColumns } = this.#options;
		const columns = new Set<string>();
		const isKnown = this.#collectColumns(node, columns);
		let size = 0;
		for (const name of columns) size += columnSizes.get(name)?.compressed ?? 0;
		const canMove =
			isKnown &&
			columns.size > 0 &&
			!this.#isForbidden(node) &&
			(!this.#isFinal || this.#isOverSortingKey(node)) &&
			(!supportedColumns || [...columns].every((name) => supportedColumns.has(name))) &&
			columns.size < queriedColumns.length;
		return { node, columns, size, canMove, isGood: canMove && this.#isGood(node) };
	}

	describeAll(node: Expression): Condition[] {
		return node.kind === "function" && node.name === "and"
			? node.args.flatMap((argument) => this.describeAll(argument))
			: [this.#describe(node)];
	}
}

function isBetter(a: Condition, b: Condition): boolean {
	if (a.canMove !== b.canMove) return a.canMove;
	if (a.isGood !== b.isGood) return a.isGood;
	return a.size !== b.size ? a.size < b.size : a.columns.size < b.columns.size;
}

function joinAll(conditions: readonly Condition[]): Expression | undefined {
	const nodes = conditions.map(({ node }) => cloneNode(node));
	return nodes.length < 2 ? nodes[0] : call("and", ...nodes);
}

/** Moves the conditions on the smallest columns from `WHERE` to `PREWHERE`. */
export function moveToPrewhere(select: SelectQuery, options: PrewhereOptions, context: RewriteContext): void {
	if (!select.where || select.prewhere) return;
	const { columnSizes, queriedColumns } = options;
	const moveAll = context.settings.bool("move_all_conditions_to_prewhere");
	let queriedSize = 0;
	for (const name of queriedColumns) queriedSize += columnSizes.get(name)?.compressed ?? 0;

	let left = new PrewhereOptimizer(select, options, context).describeAll(select.where);
	const moved: Condition[] = [];
	let movedSize = 0;
	let movedColumns = 0;
	while (left.length) {
		const best = left.reduce((a, b) => (isBetter(b, a) ? b : a));
		if (!best.canMove) break;
		if (!moveAll) {
			const isEnough =
				queriedSize > 0
					? movedSize > 0 && (movedSize + best.size) * 10 > queriedSize
					: movedColumns > 0 && (movedColumns + best.columns.size) * 4 > queriedColumns.length;
			if (isEnough) break;
		}
		movedSize += best.size;
		movedColumns += best.columns.size;
		// Others with the same columns come along.
		const comesAlong = (condition: Condition): boolean =>
			condition === best ||
			(condition.canMove && condition.columns.size === best.columns.size && [...condition.columns].every((name) => best.columns.has(name)));
		moved.push(best, ...left.filter((condition) => condition !== best && comesAlong(condition)));
		left = left.filter((condition) => !comesAlong(condition));
	}
	if (!moved.length) return;
	select.prewhere = joinAll(moved)!;
	const where = joinAll(left);
	if (where) select.where = where;
	else delete select.where;
}

/** `WHERE` checks the condition of `PREWHERE` once more, so that rows have to be left out only once. */
export function repeatPrewhere(select: SelectQuery): void {
	if (select.prewhere && select.where) select.where = call("and", cloneNode(select.prewhere), cloneNode(select.where));
}
