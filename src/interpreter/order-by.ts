import type { Header } from "../common/block.ts";
import { DbError } from "../common/errors.ts";
import type { Expression, OrderByElement, SelectQuery, SelectUnion } from "../parser/ast.ts";
import { cloneNode, columnName } from "../parser/index.ts";
import type { FillDescription, SortColumn, SortDescription } from "../processors/descriptions.ts";
import { literalText } from "../processors/aggregation-params.ts";
import type { InterpolateDescription } from "../processors/steps/index.ts";
import { type DataType, IntervalType, types } from "../types/index.ts";
import { ActionsDag } from "./actions.ts";
import { sortDirections } from "./aggregate-calls.ts";
import { castFunction } from "./cast.ts";
import { getCollator } from "./collation.ts";
import { type ConstantResult, evaluateSync } from "./constant.ts";
import type { QueryContext } from "./context.ts";
import { convertValue } from "./convert-value.ts";
import { resolveExpressions } from "./resolve.ts";
import type { RewriteContext } from "./rewrite/index.ts";
import type { Aliases } from "./tables.ts";
import { identifier } from "./tree.ts";

/** Limits larger than this are as good as none. */
const mostRows = 2 ** 64;

function limitValue(node: Expression, clause: "LIMIT" | "OFFSET", context: QueryContext): number {
	const { value, type } = evaluateSync(node, context);
	if (!type.isNumber || type.id === "bool") {
		throw new DbError("INVALID_LIMIT_EXPRESSION", `Illegal type ${type.name} of ${clause} expression, must be numeric type`);
	}
	const converted = convertValue(value, type, types.uint64);
	if (converted === null) {
		throw new DbError("INVALID_LIMIT_EXPRESSION", `The value ${literalText(value)} of ${clause} expression is not representable as UInt64`);
	}
	return Number(converted);
}

export interface Limits {
	readonly limit: number;
	readonly offset: number;
}

/** `LIMIT` and `OFFSET` of a query; 0 stands for none. */
export function limitsOf({ limit, offset }: SelectQuery, context: QueryContext): Limits {
	const length = limit ? limitValue(limit, "LIMIT", context) : 0;
	const isUsed = offset && !(limit && length === 0);
	return { limit: length, offset: isUsed ? limitValue(offset, "OFFSET", context) : 0 };
}

/** Rows that `LIMIT` and `OFFSET` can let through at most; undefined if that is all of them. */
export function rowsWithin({ limit, offset }: Limits): number | undefined {
	return limit + offset < mostRows ? limit + offset : undefined;
}

export function limitByOf({ limitBy }: SelectQuery, context: QueryContext): Limits {
	const { limit, offset } = limitBy!;
	return { limit: limitValue(limit, "LIMIT", context), offset: offset ? limitValue(offset, "OFFSET", context) : 0 };
}

/** How many rows of `ORDER BY` are needed; 0 means all. */
export function limitForSorting(select: SelectQuery, context: QueryContext): number {
	if (select.distinct || select.limitBy || select.limitWithTies || !select.limit) return 0;
	if (select.from?.some(({ kind }) => kind === "array_join")) return 0;
	return rowsWithin(limitsOf(select, context)) ?? 0;
}

const invalidFill = (message: string): never => {
	throw new DbError("INVALID_WITH_FILL_EXPRESSION", message);
};

const numberLike = new Set(["date", "date32", "datetime", "datetime64", "uuid", "ipv4", "ipv6"]);

function fillValue(node: Expression, what: string, context: QueryContext, allowInterval: boolean): ConstantResult {
	const result = evaluateSync(node, context);
	const { type } = result;
	const isFit = type.isNumber || numberLike.has(type.id) || (allowInterval && type instanceof IntervalType);
	if (!isFit) invalidFill(`Illegal type ${type.name} of ${what} expression, must be numeric type`);
	return result;
}

const unitOf = (type: DataType) => (type instanceof IntervalType ? type.unit : undefined);

const less = (a: unknown, b: unknown): boolean => (a as number | bigint) < (b as number | bigint);

function describeFill({ withFill, descending }: OrderByElement, context: QueryContext): FillDescription {
	const { from, to, step, staleness } = withFill!;
	const start = from && fillValue(from, "WITH FILL", context, false);
	const end = to && fillValue(to, "WITH FILL", context, false);
	const by = step && fillValue(step, "WITH FILL", context, true);
	const stale = staleness && fillValue(staleness, "WITH FILL STALENESS", context, true);
	const stepValue = by ? by.value : descending ? -1 : 1;
	if (Number(stepValue) === 0) invalidFill("WITH FILL STEP value cannot be zero");
	if (stale && start) invalidFill("WITH FILL STALENESS cannot be used together with WITH FILL FROM");
	const [sign, direction] = descending ? ["positive", "descending"] : ["negative", "ascending"];
	const isWrong = (value: unknown): boolean => (descending ? less(0, value) : less(value, 0));
	if (isWrong(stepValue)) invalidFill(`WITH FILL STEP value cannot be ${sign} for sorting in ${direction} direction`);
	if (stale && isWrong(stale.value)) invalidFill(`WITH FILL STALENESS value cannot be ${sign} for sorting in ${direction} direction`);
	if (start && end && start.value !== null && end.value !== null) {
		if (descending ? less(start.value, end.value) : less(end.value, start.value)) {
			const [low, high] = descending ? ["FROM", "TO"] : ["TO", "FROM"];
			invalidFill(`WITH FILL ${low} value cannot be less than ${high} value for sorting in ${direction} direction`);
		}
	}
	return {
		from: start?.value,
		fromType: start?.type,
		to: end?.value,
		toType: end?.type,
		step: stepValue,
		stepType: by?.type,
		stepUnit: by && unitOf(by.type),
		staleness: stale?.value,
		stalenessType: stale?.type,
		stalenessUnit: stale && unitOf(stale.type),
	};
}

export function sortDescriptionOf({ orderBy }: SelectQuery, context: QueryContext): SortDescription {
	return (orderBy ?? []).map(
		(element): SortColumn => ({
			name: columnName(element.expression),
			...sortDirections(element),
			collator: element.collation === undefined ? undefined : getCollator(element.collation),
			fill: element.withFill && describeFill(element, context),
		}),
	);
}

/** `WITH TOTALS` in the query or in any subquery that it reads from. */
export function hasTotalsInFrom({ withTotals, from }: SelectQuery): boolean {
	if (withTotals) return true;
	const inside = (query: SelectQuery | SelectUnion): boolean =>
		query.kind === "select" ? hasTotalsInFrom(query) : query.queries.some(inside);
	const [first] = from ?? [];
	return first?.kind === "table" && first.table.subquery !== undefined && inside(first.table.subquery.query);
}

/** The order in which `GROUP BY` can find its groups one after the other. */
export function sortDescriptionOfKeys(keys: readonly Expression[]): SortDescription {
	return keys.map((key) => ({ name: columnName(key), direction: 1, nullsDirection: 1 }));
}

/** How `INTERPOLATE` computes the columns of the rows that `WITH FILL` adds. */
export async function describeInterpolate(
	{ interpolate, orderBy }: SelectQuery,
	source: Header,
	result: Header,
	aliases: Aliases,
	context: QueryContext,
	rewriteContext: RewriteContext,
): Promise<InterpolateDescription | undefined> {
	if (!interpolate) return undefined;
	let targets: Header;
	let columns = source;
	let expressions: Expression[];
	if (interpolate.length === 0) {
		const filled = new Set(orderBy!.filter(({ withFill }) => withFill).map(({ expression }) => columnName(expression)));
		targets = columns = result.filter(({ name }) => !filled.has(name));
		expressions = targets.map(({ name }) => identifier(name));
	} else {
		const seen = new Set<string>();
		targets = interpolate.map(({ column }) => {
			const target = result.find(({ name }) => name === column);
			if (!target) throw new DbError("UNKNOWN_IDENTIFIER", `Missing column '${column}' as an INTERPOLATE expression target`);
			if (seen.has(column)) invalidFill(`Duplicate INTERPOLATE column '${column}'`);
			seen.add(column);
			return target;
		});
		expressions = interpolate.map(({ expression }) => cloneNode(expression));
		const known = new Set(source.map(({ name }) => name));
		columns = [...source, ...result.filter(({ name }) => !known.has(name))];
	}
	const plain = columns.map(({ name, type }) => ({ name, type }));
	const { actions } = await resolveExpressions(expressions, plain, context, rewriteContext, { aliases: true, project: true });
	const wanted = targets.map(({ name, type }) => ({ name, type }));
	const converting = ActionsDag.converting(context, actions.outputs, wanted, "position", castFunction(), types.string);
	const merged = ActionsDag.merge(actions, converting);
	const nameOf = (name: string): string => {
		const meant = aliases.get(name);
		return meant ? columnName(meant) : name;
	};
	return {
		actions: merged,
		inputs: new Map(merged.requiredNames.map((name) => [name, nameOf(name)])),
		outputs: merged.names.map(nameOf),
	};
}
