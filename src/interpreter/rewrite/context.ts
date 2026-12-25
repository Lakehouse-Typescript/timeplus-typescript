import type { AggregateFunctionFamily } from "../../aggregates/aggregate-function.ts";
import type { NameAndType } from "../../common/block.ts";
import type { Settings } from "../../common/settings.ts";
import type { FunctionDefinition } from "../../functions/function.ts";
import type { FunctionCall, LiteralValue, SelectQuery } from "../../parser/ast.ts";
import type { Expression } from "../../parser/ast.ts";
import type { DataType } from "../../types/index.ts";

/** A constant expression after it was computed. */
export interface Constant {
	value: LiteralValue;
	type: DataType;
}

/** Numbers for names that are made up while a query is rewritten. One object is shared by all parts of a query. */
export interface Counters {
	/** Last number given to `_subquery1`, `_subquery2`, … */
	subquery: number;
}

export type AggregateTraits = Pick<AggregateFunctionFamily, "defaultWhenEmpty" | "dependsOnOrder">;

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
