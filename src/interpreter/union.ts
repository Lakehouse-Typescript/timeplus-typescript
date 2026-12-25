import type { Column } from "../columns/index.ts";
import type { Header, NameAndType } from "../common/block.ts";
import { DbError } from "../common/errors.ts";
import type { Settings } from "../common/settings.ts";
import type { SelectQuery, SelectUnion } from "../parser/ast.ts";
import { cloneNode, columnName, parseExpression } from "../parser/index.ts";
import { sizeLimits } from "../processors/limits.ts";
import type { PlanStep } from "../processors/plan.ts";
import {
	DelayedCreatingSetsStep,
	DistinctStep,
	ExpressionStep,
	FilterStep,
	IntersectOrExceptStep,
	LimitStep,
	OffsetStep,
	UnionStep,
} from "../processors/steps/index.ts";
import type { StreamFacts } from "../storage/table.ts";
import { ConcatStep, DelayStep } from "../streaming/concat.ts";
import { type DataType, removeLowCardinality, removeNullable, types } from "../types/index.ts";
import { getLeastSupertype } from "../types/supertype.ts";
import { ActionsDag } from "./actions.ts";
import { castColumn, castFunction } from "./cast.ts";
import type { QueryContext } from "./context.ts";
import { defaultOptions, interpretQuery, type QueryInterpreter, type QueryNode, type SelectOptions } from "./query.ts";
import { resolveExpressions } from "./resolve.ts";
import { QueryRewriteContext } from "./rewrite-context.ts";
import { PreparedSets } from "./set.ts";

const namesOf = (header: Header): string => header.map(({ name }) => name).join(", ");

/** What the values of a type are for a comparison of constants: 1 and 1::uint64 are the same, 1 and 1::int64 are not. */
function kindOfValues(type: DataType): string {
	const plain = removeNullable(removeLowCardinality(type));
	return /^(u?int|float)\d+$/.exec(plain.id)?.[1] ?? plain.name;
}

/** The value of a column if it is the same constant everywhere. */
function commonConstant(columns: Header, type: DataType, context: QueryContext): Column | undefined {
	const [first] = columns;
	if (!first!.constant) return undefined;
	const text = String(first!.constant.get(0));
	const isSame = ({ type: other, constant }: NameAndType): boolean => {
		if (!constant) return false;
		if (other.equals(first!.type)) return first!.constant!.compare(0, constant, 0, 1) === 0;
		return kindOfValues(other) === kindOfValues(first!.type) && String(constant.get(0)) === text;
	};
	return columns.every(isSame) ? castColumn(first!.constant, first!.type, type, context).full() : undefined;
}

/** The names of the first query with types that fit all of them. */
function commonHeader(
	context: QueryContext,
	headers: readonly Header[],
	code: "UNION_ALL_RESULT_STRUCTURES_MISMATCH" | "INTERSECT_OR_EXCEPT_RESULT_STRUCTURES_MISMATCH",
	message: (first: string, other: string) => string,
): Header {
	const [first, ...others] = headers;
	for (const other of others) if (other.length !== first!.length) throw new DbError(code, message(namesOf(first!), namesOf(other)));
	return first!.map(({ name }, i) => {
		const columns = headers.map((header) => header[i]!);
		const type = getLeastSupertype(columns.map((column) => column.type));
		const constant = commonConstant(columns, type, context);
		return constant ? { name, type, constant } : { name, type };
	});
}

const unionMismatch = (first: string, other: string): string =>
	`Different number of columns in UNION ALL elements:\n${first}\nand\n${other}\n`;

const isSameHeader = (a: Header, b: Header): boolean =>
	a.every(({ name, type, constant }, i) => name === b[i]!.name && type.equals(b[i]!.type) && !constant === !b[i]!.constant);

/** What several queries that make one result have in common. */
abstract class CombinedInterpreter implements QueryInterpreter {
	readonly header: Header;
	readonly children: readonly QueryInterpreter[];
	protected readonly context: QueryContext;
	protected readonly options: SelectOptions;

	constructor(header: Header, children: readonly QueryInterpreter[], context: QueryContext, options: SelectOptions) {
		this.header = header;
		this.children = children;
		this.context = context;
		this.options = options;
	}

	abstract plan(): Promise<PlanStep>;

	get facts(): StreamFacts {
		const all = this.children.map((child) => child.facts);
		if (all.some(({ changelog }) => changelog !== all[0]!.changelog)) {
			throw new DbError("NOT_IMPLEMENTED", "Mixing different storage types in a union query is currently not supported");
		}
		const streaming = all.some((child) => child.streaming);
		return { ...all[0]!, streaming, aggregates: all.some(({ aggregates }) => aggregates) };
	}

	get hasAggregation(): boolean {
		return this.children.some((child) => child.hasAggregation);
	}

	get isConsistentWithoutCheckpoint(): boolean {
		return this.children.every((child) => child.isConsistentWithoutCheckpoint);
	}

	get ignoresLimits(): boolean {
		return this.options.ignoreLimits || this.children.every((child) => child.ignoresLimits);
	}

	get ignoresQuota(): boolean {
		return this.options.ignoreQuota || this.children.every((child) => child.ignoresQuota);
	}

	ignoreTotals(): void {
		for (const child of this.children) child.ignoreTotals();
	}

	/** Plans of all queries, with the same columns. */
	protected async planChildren(): Promise<PlanStep[]> {
		const steps: PlanStep[] = [];
		for (const child of this.children) {
			const step = await child.plan();
			if (isSameHeader(step.header, this.header)) steps.push(step);
			else {
				const actions = ActionsDag.converting(this.context, step.header, this.header, "position", castFunction(), types.string);
				steps.push(new ExpressionStep(step, actions, "Conversion before UNION"));
			}
		}
		return steps;
	}

	/** `additional_result_filter` */
	protected async filterResult(step: PlanStep): Promise<PlanStep> {
		const text = this.context.settings.string("additional_result_filter");
		if (this.options.depth !== 0 || text === "") return step;
		const columns = step.header.map(({ name, type }) => ({ name, type }));
		const rewriteContext = new QueryRewriteContext(this.context);
		const sets = new PreparedSets();
		const { actions, expressions } = await resolveExpressions([parseExpression(text)], columns, this.context, rewriteContext, { sets });
		const column = columnName(expressions[0]!);
		actions.outputs = [...actions.inputs, actions.get(column)];
		const filter = new FilterStep(step, actions, column, true, "Additional result filter");
		return sets.subqueries.length > 0 ? new DelayedCreatingSetsStep(filter, sets.subqueries) : filter;
	}
}

/** `UNION ALL` and `UNION DISTINCT`, and also a query alone. */
export class UnionInterpreter extends CombinedInterpreter {
	readonly #isDistinct: boolean;
	/** The settings `limit` and `offset`, if they are not yet in the query itself. */
	readonly #limit: { readonly limit: number; readonly offset: number } | undefined;

	private constructor(
		header: Header,
		children: readonly QueryInterpreter[],
		context: QueryContext,
		options: SelectOptions,
		isDistinct: boolean,
		limit: { limit: number; offset: number } | undefined,
	) {
		super(header, children, context, options);
		this.#isDistinct = isDistinct;
		this.#limit = limit;
	}

	static async create(
		union: SelectUnion,
		parent: QueryContext,
		givenOptions: SelectOptions,
		required: readonly string[],
	): Promise<UnionInterpreter> {
		const context = parent.child();
		const { settings } = context;
		let options = givenOptions;
		const isDistinct = union.modes[0] === "distinct";
		let queries: readonly QueryNode[] = union.queries;
		if (queries.length === 0) throw new DbError("LOGICAL_ERROR", "Logical error: no children in ASTSelectWithUnionQuery");
		if (union.output?.outfile) throw new DbError("INTO_OUTFILE_NOT_ALLOWED", "INTO OUTFILE is not allowed");

		const [limit, offset] = [settings.number("limit"), settings.number("offset")];
		let isLimited = options.depth === 0 && !options.limitSettingsDone && (limit > 0 || offset > 0);
		const [only] = queries;
		if (isLimited && queries.length === 1 && only!.kind === "select") {
			const query = options.modifyInPlace ? only! : cloneNode(only!);
			if (addLimitOfSettings(query, limit, offset)) {
				queries = [query];
				isLimited = false;
				options = { ...options, limitSettingsDone: true };
			}
		}
		const names =
			isDistinct || queries.some((query) => query.kind === "union" && query.modes.length > 0 && query.modes[0] !== "all") ? [] : required;
		const children: QueryInterpreter[] = [];
		for (const wanted of await requiredNames(queries, names, context, options)) {
			children.push(await interpretQuery(queries[children.length]!, context, options, wanted));
		}
		const headers = children.map((child) => child.header);
		const header =
			children.length === 1 ? headers[0]! : commonHeader(context, headers, "UNION_ALL_RESULT_STRUCTURES_MISMATCH", unionMismatch);
		return new UnionInterpreter(header, children, context, options, isDistinct, isLimited ? { limit, offset } : undefined);
	}

	async plan(): Promise<PlanStep> {
		const { settings } = this.context;
		let step: PlanStep;
		if (this.children.length === 1) step = await this.children[0]!.plan();
		else {
			step = unite(await this.planChildren(), settings);
			if (this.#isDistinct) {
				const names = this.header.map(({ name }) => name);
				step = new DistinctStep(step, names, {
					limits: sizeLimits(settings, "max_rows_in_distinct", "max_bytes_in_distinct", "distinct_overflow_mode"),
					limitHint: 0,
					preliminary: false,
					inOrder: settings.bool("optimize_distinct_in_order"),
				});
			}
		}
		if (this.#limit) {
			const { limit, offset } = this.#limit;
			if (limit > 0) step = new LimitStep(step, limit, offset, {}, "LIMIT OFFSET for SETTINGS");
			else step = new OffsetStep(step, offset, "OFFSET for SETTINGS");
		}
		return this.filterResult(step);
	}
}

/** The rows of all queries; those of queries that end come before those of queries that do not. */
function unite(steps: PlanStep[], settings: Settings): PlanStep {
	const threads = settings.number("max_threads");
	const ending = steps.filter(({ streaming }) => !streaming);
	if (ending.length === 0 || ending.length === steps.length) return new UnionStep(steps, threads);
	const live = steps.filter(({ streaming }) => streaming);
	const history = settings.bool("union_historical_queries_in_parallel") ? new UnionStep(ending, threads) : new DelayStep(ending);
	return new ConcatStep(history, new UnionStep(live, threads));
}

/** Makes `LIMIT` and `OFFSET` of a query smaller by the settings of the same names. Returns false if the query has something that forbids it. */
function addLimitOfSettings(query: SelectQuery, limit: number, offset: number): boolean {
	if (query.limitWithTies || query.orderBy?.some(({ withFill }) => withFill)) return false;
	const valueOf = (node: SelectQuery["limit"]): number | undefined =>
		node?.kind === "literal" && node.value.type === "uint64" ? Number(node.value.value) : undefined;
	const [ownLimit, ownOffset] = [valueOf(query.limit), valueOf(query.offset)];
	if ((query.limit && ownLimit === undefined) || (query.offset && ownOffset === undefined)) return false;
	const literal = (value: number) => ({ kind: "literal", value: { type: "uint64", value: BigInt(value) } }) as const;
	if (query.offset || offset > 0) query.offset = literal((ownOffset ?? 0) + offset);
	if (ownLimit !== undefined) {
		const rest = Math.max(0, ownLimit - offset);
		query.limit = literal(limit > 0 || offset === 0 ? Math.min(rest, limit) : rest);
	} else if (limit > 0) query.limit = literal(limit);
	return true;
}

/** The columns that are wanted from each query: those at the same places as in the first one. */
async function requiredNames(
	queries: readonly QueryNode[],
	required: readonly string[],
	context: QueryContext,
	options: SelectOptions,
): Promise<(readonly string[])[]> {
	if (required.length === 0 || queries.length === 1) return queries.map(() => required);
	const headers: Header[] = [];
	for (const query of queries) {
		const wanted = query.kind === "union" ? required : [];
		headers.push((await interpretQuery(query, context, { ...options, onlyAnalyze: true }, wanted)).header);
	}
	const [first] = headers;
	const positions = required.map((name) => first!.findIndex((column) => column.name === name));
	return headers.map((header, i) => {
		if (header.length !== first!.length) {
			throw new DbError("UNION_ALL_RESULT_STRUCTURES_MISMATCH", unionMismatch(namesOf(first!), namesOf(header)));
		}
		return i === 0 ? required : positions.map((position) => header[position]!.name);
	});
}

/** `INTERSECT` and `EXCEPT`. */
export class IntersectInterpreter extends CombinedInterpreter {
	readonly #operation: ConstructorParameters<typeof IntersectOrExceptStep>[1];

	private constructor(
		header: Header,
		children: readonly QueryInterpreter[],
		context: QueryContext,
		options: SelectOptions,
		operation: ConstructorParameters<typeof IntersectOrExceptStep>[1],
	) {
		super(header, children, context, options);
		this.#operation = operation;
	}

	static async create({ queries, modes }: SelectUnion, parent: QueryContext, options: SelectOptions): Promise<IntersectInterpreter> {
		const context = parent.child();
		const children: QueryInterpreter[] = [];
		// Proton gives these queries none of the options, and works with copies, but nothing of a query that is only analyzed should run.
		const inner = { ...defaultOptions, onlyAnalyze: options.onlyAnalyze };
		for (const query of queries) children.push(await interpretQuery(query, context, inner));
		if (children.some((child) => child.facts.streaming)) {
			throw new DbError("NOT_IMPLEMENTED", "Streaming query is not supported in intersect select");
		}
		const header = commonHeader(
			context,
			children.map((child) => child.header),
			"INTERSECT_OR_EXCEPT_RESULT_STRUCTURES_MISMATCH",
			(first, other) => `Different number of columns in IntersectExceptQuery elements:\n ${first} \nand\n ${other}\n`,
		);
		return new IntersectInterpreter(header, children, context, options, modes[0]!.startsWith("except") ? "except" : "intersect");
	}

	async plan(): Promise<PlanStep> {
		return this.filterResult(new IntersectOrExceptStep(await this.planChildren(), this.#operation));
	}
}
