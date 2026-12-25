import type { TypeNode } from "../types/factory.ts";

/**
 * The syntax tree. Nodes are plain objects told apart by `kind`, so a tree can be copied with {@link cloneNode}.
 * Names and string values are byte strings.
 */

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
	| { type: "map"; value: [LiteralValue, LiteralValue][] };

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
}

export interface Literal extends WithAlias {
	kind: "literal";
	value: LiteralValue;
	/** Name of the column if it is not the printed value. */
	columnName?: string;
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
	/** Written as an engine or other thing without brackets. */
	noBrackets?: boolean;
	/** Text to name the column with instead of the whole call. */
	codeName?: string;
	/** Text to name the column with instead of the name of the function. */
	coveredName?: string;
	/** Set by the planner: this call has to run after window functions. */
	afterWindow?: boolean;
}

export interface Asterisk extends WithAlias {
	kind: "asterisk";
	transformers?: ColumnsTransformer[];
}

export interface QualifiedAsterisk extends WithAlias {
	kind: "qualified_asterisk";
	qualifier: string[];
	transformers?: ColumnsTransformer[];
}

/** `COLUMNS('pattern')`, `COLUMNS(a, b)`, each also behind `table.`. */
export interface ColumnsMatcher extends WithAlias {
	kind: "columns";
	pattern?: string;
	list?: Expression[];
	qualifier?: string[];
	transformers?: ColumnsTransformer[];
}

export type ColumnsTransformer =
	| { kind: "apply"; functionName: string; parameters?: Expression[]; prefix?: string }
	| { kind: "apply_lambda"; parameter: string; body: Expression; prefix?: string }
	| { kind: "except"; strict: boolean; names?: string[]; pattern?: string }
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

export type Expression = Identifier | Literal | FunctionCall | Asterisk | QualifiedAsterisk | ColumnsMatcher | Subquery | QueryParameter;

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
	/** `true` if nulls are greater than all values in the order that was asked for: last for ascending. */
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
	/** `name = {parameter:type}` */
	parameter?: QueryParameter;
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
}

/** `INTO OUTFILE`, `FORMAT` and `SETTINGS` behind a query. */
export interface QueryOutput {
	format?: string;
	outfile?: Expression;
	compression?: Expression;
	compressionLevel?: Expression;
	outfileMode?: "append" | "truncate" | "and_stdout";
	settings?: SettingChange[];
}

export interface TableName {
	database?: string;
	table: string;
	uuid?: string;
	/** Set if the names are `{name:identifier}`. */
	parameters?: { database?: QueryParameter; table?: QueryParameter };
}

export interface ColumnDeclaration {
	kind: "column";
	name: string;
	type?: TypeNode;
	nullable?: boolean;
	default?: { type: "default" | "materialized" | "alias" | "ephemeral"; expression?: Expression };
	comment?: string;
	codec?: FunctionCall;
	statistics?: FunctionCall;
	ttl?: Expression;
	collation?: string;
	primaryKey?: boolean;
	settings?: SettingChange[];
}

export type { TypeNode };

/** Copies a tree. */
export function cloneNode<T>(node: T): T {
	if (node === null || typeof node !== "object") return node;
	if (Array.isArray(node)) return node.map(cloneNode) as T;
	const copy: Record<string, unknown> = {};
	for (const key in node) copy[key] = cloneNode(node[key]);
	return copy as T;
}
