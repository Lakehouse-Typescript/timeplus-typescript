import type { AggregateFunction, AggregateFunctionFamily } from "../aggregates/aggregate-function.ts";
import type { Column, Value } from "../columns/index.ts";
import type { DataType, IntervalUnit } from "../types/index.ts";

/** Compares strings by the rules of a language, for `COLLATE`. */
export interface Collator {
	readonly locale: string;
	/** Both are byte strings. */
	compare(a: string, b: string): number;
}

/** `WITH FILL` of one column of `ORDER BY`. */
export interface FillDescription {
	readonly from?: Value | undefined;
	readonly fromType?: DataType | undefined;
	readonly to?: Value | undefined;
	readonly toType?: DataType | undefined;
	readonly step: Value;
	/** Without it the value tells: it is a float if it has a fraction. */
	readonly stepType?: DataType | undefined;
	readonly stepUnit?: IntervalUnit | undefined;
	readonly staleness?: Value | undefined;
	readonly stalenessType?: DataType | undefined;
	readonly stalenessUnit?: IntervalUnit | undefined;
}

export interface SortColumn {
	readonly name: string;
	/** 1 is ascending, -1 descending. */
	readonly direction: 1 | -1;
	/** 1 if null and nan count as greater than all else, -1 if less. Equal to {@link direction} for `NULLS LAST`. */
	readonly nullsDirection: 1 | -1;
	readonly collator?: Collator | undefined;
	readonly fill?: FillDescription | undefined;
}

export type SortDescription = readonly SortColumn[];

/** One aggregate function of a `GROUP BY`. */
export interface AggregateDescription {
	/** Name of the column with the result. */
	readonly name: string;
	readonly function: AggregateFunction;
	readonly parameters: readonly Value[];
	/** Names of columns of the input. */
	readonly arguments: readonly string[];
}

export type FrameBound = "unbounded" | "current" | "offset";

export interface FrameOffset {
	readonly value: Value;
	readonly type: DataType;
}

export interface WindowFrame {
	/** Nobody wrote a frame. */
	readonly isDefault: boolean;
	readonly type: "rows" | "groups" | "range";
	readonly begin: FrameBound;
	readonly beginOffset?: FrameOffset;
	readonly beginPreceding: boolean;
	readonly end: FrameBound;
	readonly endOffset?: FrameOffset;
	readonly endPreceding: boolean;
}

export interface WindowFunctionDescription {
	readonly name: string;
	readonly function: AggregateFunction;
	/** Absent for functions with combinators. */
	readonly family: AggregateFunctionFamily | undefined;
	readonly parameters: readonly Value[];
	readonly arguments: readonly string[];
	readonly argumentTypes: readonly DataType[];
}

/** One `OVER (…)` with all functions that use it. */
export interface WindowDescription {
	readonly name: string;
	readonly partitionBy: SortDescription;
	readonly orderBy: SortDescription;
	/** {@link partitionBy} and then {@link orderBy}. */
	readonly fullSort: SortDescription;
	readonly frame: WindowFrame;
	readonly functions: readonly WindowFunctionDescription[];
}

/** `limit` of 0 means none. What happens beyond it: throw, or stop taking new rows. */
export interface SizeLimits {
	readonly maxRows: number;
	readonly maxBytes: number;
	readonly overflow: "throw" | "break";
}

export type JoinKind = "inner" | "left" | "right" | "full" | "cross" | "comma";
export type JoinStrictness = "unspecified" | "right_any" | "any" | "all" | "asof" | "semi" | "anti" | "latest" | "range_asof";
export type AsofInequality = "less" | "less_or_equals" | "greater" | "greater_or_equals";

/** One of the alternatives of `ON a OR b`: equal keys, and conditions on one side only. */
export interface JoinClause {
	readonly leftKeys: readonly string[];
	readonly rightKeys: readonly string[];
	/** Name of a column of the side; only rows where it is not 0 can match. */
	readonly leftCondition?: string | undefined;
	readonly rightCondition?: string | undefined;
}

/** What a join has to do. All columns that it names are there already in its inputs. */
export interface JoinDescription {
	readonly kind: JoinKind;
	readonly strictness: JoinStrictness;
	readonly clauses: readonly JoinClause[];
	/** For `ASOF`: how the last key of the left side compares to that of the right side. */
	readonly asofInequality: AsofInequality;
	/** Cells without a match are null and not defaults. */
	readonly useNulls: boolean;
	/** Columns of the right side that the result has, in this order after all columns of the left side. */
	readonly addedColumns: readonly {
		readonly name: string;
		readonly type: DataType;
		/** Name on the right side, if it is another. */
		readonly source?: string;
		/** The value of a constant, which only a cross join lets be one. */
		readonly constant?: Column | undefined;
	}[];
	/** Keys of the right side that the result needs and that have the value of the left key, as `USING` has it. */
	readonly rightKeysFromLeft: readonly {
		readonly name: string;
		readonly leftName: string;
		/** Type of the key on the right side, if it is not that of the left key. */
		readonly type?: DataType;
	}[];
	/** For `USING`: keys of the left side that take the value of the right key in rows that only the right side has. */
	readonly leftKeysFromRight?: readonly { readonly leftName: string; readonly name: string }[];
	readonly limits: SizeLimits;
	readonly maxBlockSize: number;
	/** How many rows without a partner come in one chunk. */
	readonly unmatchedBlockSize: number;
	/** Rows of the right side replace earlier rows with the same key, for the engine `Join` with `join_any_take_last_row`. */
	readonly anyTakesLast?: boolean;
}
