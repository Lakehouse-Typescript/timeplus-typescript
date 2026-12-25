import { type AggregateFunctionFamily, findAggregateFamily } from "../../aggregates/aggregate-function.ts";
import type { Value } from "../../columns/index.ts";
import type { NameAndType } from "../../common/block.ts";
import { DbError } from "../../common/errors.ts";
import { findHints, hintsSuffix } from "../../common/hints.ts";
import type { Settings } from "../../common/settings.ts";
import { type FunctionDefinition, functionNames } from "../../functions/function.ts";
import type { Expression, FunctionCall, SelectQuery } from "../../parser/index.ts";
import type { DataType } from "../../types/index.ts";

/** A constant expression after it was computed. */
export interface Constant {
	readonly value: Value;
	readonly type: DataType;
}

/** Numbers for names that are made up while a query is rewritten. One object is shared by all parts of a query. */
export interface Counters {
	/** Last number given to `_subquery1`, `_subquery2`, … */
	subquery: number;
}

export interface AggregateTraits extends Pick<AggregateFunctionFamily, "defaultWhenEmpty" | "dependsOnOrder"> {
	/** Made with `CREATE AGGREGATE FUNCTION`. */
	readonly userDefined?: boolean;
}

/** What the rewriting of a query asks the rest of the engine. */
export interface RewriteContext {
	readonly settings: Settings;
	readonly counters: Counters;
	/** An ordinary or user-defined function. Knows aliases and names that may be written in any case. */
	findFunction(name: string): FunctionDefinition | undefined;
	/** What is known about an aggregate function, given its name with combinators such as `sum_if`. User-defined ones are found too. */
	findAggregateFunction(name: string): AggregateTraits | undefined;
	/** The lambda of a function made with `CREATE FUNCTION name AS (x) -> …`. */
	sqlFunction?(name: string): FunctionCall | undefined;
	/** Computes an expression without columns. Throws if it is not constant. */
	evaluate(expression: Expression): Constant;
	/** The type of an expression over columns. Throws if it has none. */
	typeOf(expression: Expression, columns: Iterable<NameAndType>): DataType;
}

/** A query, or an expression that stands alone, such as the default of a column. */
export type Rewritable = SelectQuery | Expression;

export function newCounters(): Counters {
	return { subquery: 0 };
}

/** Finds an ordinary function, or throws. */
export function functionNamed(name: string, context: RewriteContext): FunctionDefinition {
	const found = context.findFunction(name);
	if (found) return found;
	const isAggregate = findAggregateFamily(name) !== undefined;
	const note = isAggregate ? ". There is an aggregate function with the same name, but ordinary function is expected here" : "";
	throw new DbError("UNKNOWN_FUNCTION", `Unknown function ${name}${note}${hintsSuffix(findHints(name, functionNames()))}`);
}

/** Whether a function gives different values for different arguments, as far as that is known without their types. */
export function isInjective(name: string, context: RewriteContext): boolean {
	const found = functionNamed(name, context);
	return found.injective === true && found.name !== "reverse";
}
