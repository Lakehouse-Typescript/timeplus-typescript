import type { TypeNode } from "../types/factory.ts";
import type { ExplainQuery } from "./ast-statements.ts";

/**
 * The syntax tree of queries; statements other than `SELECT` are in `ast-statements.ts`, which this file exports too.
 * Nodes are plain objects told apart by `kind`, so a tree can be copied with {@link cloneNode}. Names and string values are byte strings.
 */
export type * from "./ast-statements.ts";

/** A constant as it was written. */
export type LiteralValue =
	| { type: "null" }
	| { type: "bool"; value: boolean }
	/** Whole numbers that are not negative. */
	| { type: "uint64"; value: bigint }
	/** Negative whole numbers. */
	| { type: "int64"; value: bigint }
	| { type: "uint128" | "uint256" | "int128" | "int256"; value: bigint }
	| { type: "float64"; value: number }
	| { type: "string"; value: string }
	| { type: "array" | "tuple"; value: LiteralValue[] }
	| { type: "map"; value: [LiteralValue, LiteralValue][] }
	| ComputedLiteral;

/**
 * Constants of types that have no notation of their own. They are not written in queries, but come from what has been computed, for example
 * the value of a scalar subquery. `value` is the one that columns have, `text` is what is printed in quotes.
 */
export type ComputedLiteral =
	| { type: "decimal32" | "decimal64" | "decimal128" | "decimal256"; value: number | bigint; scale: number; text: string }
	| { type: "uuid" | "ipv4"; value: number | bigint; text: string }
	| { type: "ipv6"; value: string; text: string };

interface WithAlias {
	alias?: string;
	/** Print the alias instead of the expression where the column is named; set when an alias is put in place of its name. */
	preferAlias?: boolean;
}

export interface Identifier extends WithAlias {
	kind: "identifier";
	/** `db.table.column` has three parts. */
	parts: string[];
	/** For tables: the uuid of `TABLE UUID '…'`. */
	uuid?: string;
	/** Parts given as `{name:identifier}`, by position. */
	parameters?: Record<number, QueryParameter>;
	/** It names a table and not a column. The names of `FROM` do not need this. */
	isTable?: boolean;
	/** For columns with one part: the name of the table that stood in front. Printed (`table.column`), but not part of the name. */
	table?: string;
	/** For columns: position of the table in `FROM`, once it is known. Such a name cannot stand for an alias. */
	membership?: number;
}

export interface Literal extends WithAlias {
	kind: "literal";
	value: LiteralValue;
	/** Name of the column if it is not the printed value. */
	columnName?: string;
	/** Name the column of a tuple as `tuple(1, 2)` and not as `(1, 2)`. */
	legacyTupleName?: boolean;
	/** The text of what was written in front of `::`. */
	beforeCast?: boolean;
}

export interface FunctionCall extends WithAlias {
	kind: "function";
	name: string;
	args: Expression[];
	/** The first brackets of `quantile(0.9)(x)`. */
	parameters?: Expression[];
	/** `name` of `OVER name`. */
	windowName?: string;
	/** Definition of `OVER (…)`. */
	window?: WindowDefinition;
	/** `RESPECT NULLS` or `IGNORE NULLS`. */
	nulls?: "respect" | "ignore";
	/** `x -> …`; args are the tuple of parameters and the body. */
	lambda?: boolean;
	/** It is an engine or codec, which is printed without brackets if there are no arguments. */
	noBrackets?: boolean;
	/** For those: brackets were written with nothing in them. Only `EXPLAIN AST` shows it. */
	emptyBrackets?: boolean;
	/** Text to name the column with instead of the whole call. */
	codeName?: string;
	/** Text to name the column with instead of the name of the function. */
	coveredName?: string;
	/** The name was written with a dot, as `database.view(…)`. */
	compoundName?: boolean;
	/** Set by the planner: this call has to run after window functions. */
	afterWindow?: boolean;
}

export interface Asterisk extends WithAlias {
	kind: "asterisk";
	/** What stands in front of the dot of `(expression).*`. */
	expression?: Expression;
	transformers?: ColumnsTransformer[];
}

export interface QualifiedAsterisk extends WithAlias {
	kind: "qualified_asterisk";
	qualifier: string[];
	/** Parts of the qualifier given as `{name:identifier}`, by position. */
	qualifierParameters?: Record<number, QueryParameter>;
	transformers?: ColumnsTransformer[];
}

/** `COLUMNS('pattern')`, `COLUMNS(a, b)`, each also behind `table.`. */
export interface ColumnsMatcher extends WithAlias {
	kind: "columns";
	pattern?: string;
	list?: Expression[];
	/** What stands in front of the dot of `(expression).COLUMNS(…)`. */
	expression?: Expression;
	qualifier?: string[];
	qualifierParameters?: Record<number, QueryParameter>;
	transformers?: ColumnsTransformer[];
}

export type ColumnsTransformer =
	| { kind: "apply"; functionName: string; parameters?: Expression[]; prefix?: string }
	| { kind: "apply_lambda"; parameter: string; body: Expression; prefix?: string }
	| {
			kind: "except";
			strict: boolean;
			names?: string[];
			/** By position of the name: given as `{name:identifier}`. */
			parameters?: (QueryParameter | undefined)[];
			pattern?: string;
	  }
	| { kind: "replace"; strict: boolean; replacements: { name: string; expression: Expression }[] };

export interface Subquery extends WithAlias {
	kind: "subquery";
	query: SelectUnion;
	/** Set if the query stands for a name of `WITH name AS (…)`. */
	cteName?: string;
}

/** `{name:type}` */
export interface QueryParameter extends WithAlias {
	kind: "parameter";
	name: string;
	type: string;
}

/** `SETTINGS a = 1` as the last argument of a table function or of an engine. */
export interface SettingsArgument extends WithAlias {
	kind: "settings";
	changes: SettingChange[];
}

/** `[start, end)` as an argument of the table function `session`; a square bracket includes the row, a round one does not. */
export interface SessionRange extends WithAlias {
	kind: "session_range";
	start: Expression;
	end: Expression;
	includeStart: boolean;
	includeEnd: boolean;
}

/**
 * A query can be an argument without brackets of its own: `view(SELECT 1)`, `exists(SELECT 1)`.
 * Settings are only found among the arguments of table functions and engines,
 * and ranges only among those of `session`. `EXPLAIN` is the argument of `viewExplain`.
 */
export type Expression =
	| Identifier
	| Literal
	| FunctionCall
	| Asterisk
	| QualifiedAsterisk
	| ColumnsMatcher
	| Subquery
	| QueryParameter
	| (SelectUnion & WithAlias)
	| SettingsArgument
	| SessionRange
	| (ExplainQuery & WithAlias);

export interface WindowDefinition {
	kind: "window_definition";
	parentName?: string;
	partitionBy?: Expression[];
	orderBy?: OrderByElement[];
	frame?: {
		type: "rows" | "range" | "groups";
		begin: WindowBound;
		end: WindowBound;
	};
}

export type WindowBound = { type: "unbounded" | "current" | "offset"; offset?: Expression; preceding: boolean };

export interface OrderByElement {
	kind: "order_by_element";
	expression: Expression;
	descending: boolean;
	/** `true` if nulls count as greater than all values: they come last for ascending and first for descending order. */
	nullsLast?: boolean;
	/** `NULLS FIRST` or `NULLS LAST` was written. */
	nullsExplicit?: boolean;
	collation?: string;
	withFill?: { from?: Expression; to?: Expression; step?: Expression; staleness?: Expression };
}

/** `WITH name AS (…)` or `WITH expression AS name`. */
export type WithItem = { kind: "with_subquery"; name: string; query: Subquery } | { kind: "with_expression"; expression: Expression };

export type JoinKind = "inner" | "left" | "right" | "full" | "cross" | "comma";
export type JoinStrictness = "unspecified" | "any" | "all" | "asof" | "semi" | "anti" | "latest" | "right_any";

export interface TableExpression {
	kind: "table_expression";
	/** Exactly one of the next three. */
	table?: Identifier;
	func?: FunctionCall;
	subquery?: Subquery;
	alias?: string;
	final?: boolean;
	sample?: { numerator: bigint; denominator: bigint };
	sampleOffset?: { numerator: bigint; denominator: bigint };
}

export type TablesElement =
	| {
			kind: "table";
			table: TableExpression;
			/** Absent for the first table. */
			join?: {
				global?: boolean;
				locality?: "global" | "local";
				strictness: JoinStrictness;
				type: JoinKind;
				using?: Expression[];
				on?: Expression;
			};
	  }
	| { kind: "array_join"; left: boolean; expressions: Expression[] };

/** The `EMIT` clause of a streaming query. Intervals are calls such as `to_interval_second(2)`. */
export interface EmitClause {
	kind: "emit";
	mode?: "stream" | "changelog" | "delta";
	afterWindowClose?: boolean;
	delay?: Expression;
	periodic?: Expression;
	repeat?: boolean;
	onUpdate?: boolean;
	batch?: Expression;
	perEvent?: boolean;
	timeout?: Expression;
	last?: Expression;
	onProcessingTime?: boolean;
	/** `AFTER SESSION CLOSE` and `AFTER KEY EXPIRE` */
	session?: { timeColumn?: Expression; startColumn?: Expression; endColumn?: Expression; maxSpan: Expression; onlyMaxSpan: boolean };
}

export interface SettingChange {
	name: string;
	value: LiteralValue;
	/** `name = DEFAULT` */
	isDefault?: boolean;
	/** `disk = disk(type = 's3', …)`; then `value` is null. */
	functionValue?: FunctionCall;
}

export interface InterpolateElement {
	kind: "interpolate_element";
	column: string;
	expression: Expression;
}

export interface SelectQuery {
	kind: "select";
	with?: WithItem[];
	withRecursive?: boolean;
	distinct?: boolean;
	/** `DISTINCT ON (…)` */
	distinctOn?: Expression[];
	select: Expression[];
	from?: TablesElement[];
	prewhere?: Expression;
	where?: Expression;
	partitionBy?: Expression[];
	shuffleBy?: Expression[];
	groupBy?: Expression[];
	/** `GROUPING SETS`: replaces {@link groupBy}. */
	groupingSets?: Expression[][];
	groupByAll?: boolean;
	/** Set by the planner: constant keys were taken out of {@link groupBy}. */
	hasConstantKeys?: boolean;
	withTotals?: boolean;
	withRollup?: boolean;
	withCube?: boolean;
	having?: Expression;
	windows?: { name: string; definition: WindowDefinition }[];
	orderBy?: OrderByElement[];
	orderByAll?: boolean;
	interpolate?: InterpolateElement[];
	limitBy?: { limit: Expression; offset?: Expression; by: Expression[] };
	limit?: Expression;
	offset?: Expression;
	limitWithTies?: boolean;
	emit?: EmitClause;
	settings?: SettingChange[];
}

export type UnionMode =
	"unspecified" | "all" | "distinct" | "except" | "except_all" | "except_distinct" | "intersect" | "intersect_all" | "intersect_distinct";

/** One or more queries. `modes[i]` stands between query `i` and `i + 1`. */
export interface SelectUnion {
	kind: "union";
	queries: (SelectQuery | SelectUnion)[];
	modes: UnionMode[];
	/** Two queries with `INTERSECT` or `EXCEPT` between them, taken out of a longer union. They are printed without brackets. */
	separated?: boolean;
	output?: QueryOutput;
	/** `SUBSCRIBE TO SELECT …` and `RECOVER FROM …`. */
	executeMode?: "subscribe" | "recover";
}

/** `INTO OUTFILE`, `FORMAT` and `SETTINGS` behind a query. */
export interface QueryOutput {
	format?: string;
	outfile?: string;
	compression?: string;
	settings?: SettingChange[];
}

export { cloneNode } from "./children.ts";
export type { TypeNode };
