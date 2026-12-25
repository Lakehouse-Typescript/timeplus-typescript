import type { NameAndType } from "../src/common/block.ts";
import { DbError } from "../src/common/errors.ts";
import type { Settings } from "../src/common/settings.ts";
import { collectJoinKeys } from "../src/interpreter/join-keys.ts";
import { valueToLiteral } from "../src/interpreter/literal.ts";
import { resultName } from "../src/interpreter/rewrite/collect.ts";
import {
	addEventTimeCondition,
	analyzeShape,
	applyEmitLast,
	applyWithAlias,
	applyWithGlobal,
	applyWithSubquery,
	checkEmit,
	checkEmitVersion,
	collectAggregates,
	collectArrayJoin,
	collectRequiredColumns,
	collectSeekPoints,
	collectWindowFunctions,
	emitsChangelog,
	joinKindAndStrictness,
	markAfterWindow,
	markLegacyTuples,
	moveToPrewhere,
	normalizeQuery,
	normalizeUnions,
	optimizeConditions,
	optimizeCounts,
	optimizeLogicalExpressions,
	optimizeQuery,
	orderForErrors,
	parseSeekTo,
	pushPredicatesDown,
	removeUnneededColumns,
	renameDuplicatedColumns,
	repeatPrewhere,
	replaceAliasColumns,
	resolveJoinStrictness,
	rewriteJoins,
	rewritePartitionBy,
	type StreamSemantic,
	semanticOf,
	semanticsOfQuery,
	separateIntersectExcept,
	shareJsonValues,
	substituteStreamingFunctions,
	trackChanges,
	translateQualifiedNames,
	unnestSubqueries,
} from "../src/interpreter/rewrite/index.ts";
import { joinOf } from "../src/interpreter/rewrite/joins.ts";
import { castTo } from "../src/interpreter/rewrite/types.ts";
import { deltaColumn, isInOperator, rewrite } from "../src/interpreter/rewrite/walk.ts";
import { TableJoin } from "../src/interpreter/table-join.ts";
import { type TableAlias, type TableColumns, tablePrefix } from "../src/interpreter/tables.ts";
import { call, identifier } from "../src/interpreter/tree.ts";
import {
	aliasOrColumnName,
	backQuote,
	type CreateQuery,
	cloneNode,
	columnName,
	type Expression,
	type FunctionCall,
	formatNode,
	type Identifier,
	type LiteralValue,
	parseExpression,
	parseStatement,
	type SelectQuery,
	type SelectUnion,
	type TableExpression,
} from "../src/parser/index.ts";
import { ColumnsDescription, type DefaultKind } from "../src/storage/columns.ts";
import type { ColumnSize, ConstraintDescription, KeyDescription, StorageSemantic, TableMetadata } from "../src/storage/table.ts";
import { type DataType, NullableType, parseType, TupleType } from "../src/types/index.ts";
import { subcolumnsOf } from "../src/types/subcolumns.ts";
import { plainText, type ServerContext } from "./rewrite-server.ts";

/** Rewrites whole queries as `EXPLAIN SYNTAX` does. What the engine knows of tables is asked from a real Proton. */

interface Source {
	readonly engine: string;
	readonly metadata: TableMetadata;
	readonly virtuals: readonly NameAndType[];
	readonly sizes: ReadonlyMap<string, ColumnSize>;
	/** The rows come from a subquery or a view. */
	readonly proxiesQuery: boolean;
	readonly isView: boolean;
	readonly canUsePrewhere: boolean;
	readonly semantic: StreamSemantic;
	readonly window?: "Tumble" | "Hop" | "Session" | undefined;
	/** A view whose result changes for ever. */
	readonly aggregatesStream?: boolean | undefined;
}

/** What is known of a query after it was rewritten. */
interface QueryInfo {
	readonly header: QueryColumn[];
	readonly semantic: StreamSemantic;
	/** Its result changes for ever. */
	readonly aggregatesStream: boolean;
}

interface Options {
	readonly isSubquery: boolean;
	readonly inPlace: boolean;
	readonly removeDuplicates: boolean;
	readonly allColumns: boolean;
	readonly depth: number;
}

const topLevel: Options = { isSubquery: false, inPlace: true, removeDuplicates: false, allColumns: false, depth: 0 };

const sequenceColumn = "_tp_sn";
const reservedColumns = new Set(["_tp_time", sequenceColumn, "_tp_index_time"]);

const virtualColumns: Readonly<Record<string, string>> = {
	_part: "low_cardinality(string)",
	_part_index: "uint64",
	_part_uuid: "uuid",
	_partition_id: "low_cardinality(string)",
	_partition_value: "string",
	_sample_factor: "float64",
	_part_offset: "uint64",
	_row_exists: "uint8",
	_block_number: "uint64",
	_tp_append_time: "int64",
	_tp_ingest_time: "int64",
	_tp_consume_time: "int64",
	_tp_process_time: "int64",
	_tp_shard: "int32",
	_table: "low_cardinality(string)",
	_path: "low_cardinality(string)",
	_file: "low_cardinality(string)",
	_shard_num: "uint32",
	[deltaColumn]: "int8",
};

interface QueryColumn extends NameAndType {
	/** Set if the column has the same value in all rows, whatever the tables have. */
	readonly fixed?: Expression | undefined;
}

/** A column whose type is only asked for when somebody wants it. */
function lazyColumn(name: string, typeOf: () => DataType, fixed: Expression | undefined): QueryColumn {
	let type: DataType | undefined;
	return {
		name,
		fixed,
		get type() {
			type ??= typeOf();
			return type;
		},
	};
}

const windows: Readonly<Record<string, Source["window"]>> = { tumble: "Tumble", hop: "Hop", session: "Session" };

interface StreamColumns extends TableColumns {
	readonly stream: StreamSemantic;
}

/** How the rows of a stream relate to each other by its definition. */
function storageSemantic(definition: string): StorageSemantic {
	const [, mode] = /\bmode = '(\w+)'/.exec(definition) ?? [];
	return mode === "changelog" || mode === "changelog_kv" || mode === "versioned_kv" ? mode : "append";
}

const quote = (text: string): string => `'${text.replace(/[\\']/g, "\\$&")}'`;

const uniqueColumns = (columns: readonly NameAndType[]): NameAndType[] => {
	const seen = new Set<string>();
	return columns.filter(({ name }) => !seen.has(name) && seen.add(name));
};

const tableExpressions = (select: SelectQuery): TableExpression[] =>
	(select.from ?? []).flatMap((element) => (element.kind === "table" ? [element.table] : []));

/** What the parser gives for the keys of a table. */
function keyList(text: string): Expression[] {
	if (!text) return [];
	const list = parseExpression(`tuple(${text})`);
	return list.kind === "function" ? list.args : [];
}

export class QueryRewriter {
	readonly #context: ServerContext;
	readonly #database: string;
	readonly #sources: Map<string, Source>;
	/** Queries over streams do not end, as on the port for streaming. */
	readonly #streaming: boolean;

	/** `sources` keeps what is known of tables between queries, until they change. */
	constructor(context: ServerContext, database: string, sources: Map<string, Source> = new Map(), streaming = false) {
		this.#streaming = streaming;
		this.#context = context;
		this.#database = database;
		this.#sources = sources;
	}

	/** `EXPLAIN SYNTAX` of a statement that has queries in it. */
	explain(statement: object): void {
		const { settings } = this.#context;
		if (settings.bool("enable_global_with_statement")) applyWithGlobal(statement);
		separateIntersectExcept(statement);
		normalizeUnions(statement, settings.string("union_default_mode"));
		this.#explainBelow(statement);
	}

	#explainBelow(node: unknown): void {
		if (node === null || typeof node !== "object") return;
		if ((node as { kind?: string }).kind === "select") {
			const select = node as SelectQuery;
			const { viewQuery } = this.#interpretSelect(select, this.#context, topLevel, []);
			if (viewQuery) this.#replaceView(select, viewQuery);
			return;
		}
		for (const child of Object.values(node)) this.#explainBelow(child);
	}

	#replaceView(select: SelectQuery, query: SelectUnion): TableExpression {
		const [first] = tableExpressions(select);
		const old = { ...first! };
		const alias = first!.alias || (first!.table ? first!.table.parts.at(-1)! : first!.func!.name);
		first!.subquery = { kind: "subquery", query };
		first!.alias = alias;
		delete first!.table;
		delete first!.func;
		return old;
	}

	/** Names of the columns that a query gives; their types are asked from the server. */
	#describe(union: SelectUnion, context: ServerContext, options: Partial<Options> = {}): QueryInfo {
		return this.#interpretUnion(union, context, { ...topLevel, isSubquery: true, inPlace: false, ...options }, []);
	}

	#interpretUnion(union: SelectUnion, context: ServerContext, options: Options, required: readonly string[]): QueryInfo {
		const interpret = (query: SelectQuery | SelectUnion, asOptions: Options, names: readonly string[]): QueryInfo =>
			query.kind === "union"
				? this.#interpretUnion(query, context, asOptions, names)
				: this.#interpretSelect(query, context, asOptions, names);
		const needsAll = !!union.separated || union.modes.some((mode) => mode !== "all");
		const namesOf: (readonly string[])[] = union.queries.map(() => required);
		if (!needsAll && required.length && union.queries.length > 1) {
			const headers = union.queries.map((query) => interpret(query, { ...options, inPlace: false }, []).header);
			const positions = required.map((name) => headers[0]!.findIndex((column) => column.name === name));
			headers.forEach((header, i) => {
				if (header.length !== headers[0]!.length) {
					throw new DbError("UNION_ALL_RESULT_STRUCTURES_MISMATCH", "Different number of columns in UNION ALL elements:");
				}
				if (i) namesOf[i] = positions.map((position) => header[position]!.name);
			});
		}
		// `INTERSECT` and `EXCEPT` work with copies of their queries.
		const asOptions = union.separated ? { ...options, inPlace: false } : options;
		const queries = union.queries.map((query, i) => interpret(query, asOptions, needsAll ? [] : namesOf[i]!));
		const headers = queries.map(({ header }) => header);
		const [{ semantic }] = queries as [QueryInfo];
		if (queries.some((query) => query.semantic.changelog !== semantic.changelog)) {
			throw new DbError("NOT_IMPLEMENTED", "Mixing different storage types in a union query is currently not supported");
		}
		const count = headers[0]!.length;
		if (headers.some((header) => header.length !== count)) {
			throw new DbError(
				union.separated ? "INTERSECT_OR_EXCEPT_RESULT_STRUCTURES_MISMATCH" : "UNION_ALL_RESULT_STRUCTURES_MISMATCH",
				"Different number of columns in UNION ALL elements:",
			);
		}
		// Only what is the same in all queries is a constant.
		const isSame = ({ fixed }: QueryColumn, i: number): boolean =>
			!!fixed && headers.every((header) => header[i]!.fixed && columnName(header[i]!.fixed!) === columnName(fixed));
		return {
			header: headers[0]!.map((column, i) => lazyColumn(column.name, () => column.type, isSame(column, i) ? column.fixed : undefined)),
			semantic,
			aggregatesStream: queries.some((query) => query.aggregatesStream),
		};
	}

	/** Asks the server for the types of the columns of a query. */
	#header(
		select: SelectQuery,
		names: readonly string[],
		context: ServerContext,
		original: SelectQuery,
		tables: readonly TableColumns[],
	): QueryColumn[] {
		// The server does not describe queries that have two columns with the same name.
		const seen = new Set<string>();
		const text = plainText({
			...original,
			select: original.select.filter((node) => node.kind === "asterisk" || (!seen.has(resultName(node)) && seen.add(resultName(node)))),
		});
		const describe = (query: string): Map<string, DataType> =>
			new Map(context.ask(`DESCRIBE (${query})`).map(([column, type]) => [column!, parseType(type!)]));
		let types: Map<string, DataType> | undefined;
		return names.map((name, i) => {
			const node = select.select.find((candidate) => resultName(candidate) === name)!;
			const typeOf = (): DataType => {
				// The names that joins of many tables get mean something else when they are read again.
				if (node.kind === "identifier" && !context.settings.bool("join_use_nulls")) {
					const own = [columnName(node), node.parts.slice(1).join(".")];
					const from = tables.filter((_, side) => node.membership === undefined || node.membership === side);
					const column = from.flatMap(({ columns }) => columns).find((candidate) => own.includes(candidate.name));
					if (column) return column.type;
				}
				try {
					types ??= describe(text);
				} catch (error) {
					// An asterisk gave the same column again.
					if (!original.select.some(({ kind }) => kind === "asterisk")) throw error;
					return [...describe(plainText({ ...original, select: [node] })).values()][0]!;
				}
				return types.get(name) ?? [...types.values()][i] ?? [...types.values()][0]!;
			};
			const isConstant = node.kind !== "identifier" && node.kind !== "subquery" && !collectRequiredColumns(node).names.size;
			return lazyColumn(name, typeOf, isConstant ? node : undefined);
		});
	}

	#interpretSelect(
		original: SelectQuery,
		outer: ServerContext,
		options: Options,
		required: readonly string[],
	): QueryInfo & { viewQuery?: SelectUnion | undefined } {
		const select = options.inPlace ? original : cloneNode(original);
		const asked = cloneNode(original);
		let { settings } = outer;
		if (select.settings?.length) {
			settings = settings.clone();
			applySettings(settings, select.settings);
		}
		const context = outer.withSettings(settings);
		if (!options.isSubquery) {
			if (settings.bool("enable_global_with_statement")) applyWithAlias(select);
			applyWithSubquery(select);
		}
		if (settings.bool("unnest_subqueries")) unnestSubqueries(select);
		checkEmit(select);
		applyEmitLast(select, context);

		const hasAggregates = analyzeShape(select, context).aggregates;
		const isAggregated = !!select.groupBy || collectAggregates(cloneNode(select), context).length > 0;
		const joinKind = joinKindAndStrictness(select, context);
		const child = { ...options, isSubquery: true, removeDuplicates: false, depth: options.depth + 1 };
		const resolve = () => {
			let tables = this.#resolve(select, context, options);
			if (tableExpressions(select).length > 1) {
				rewriteJoins(select, tables, { changelog: emitsChangelog(select), isSubquery: options.isSubquery }, context);
				tables = this.#resolve(select, context, options);
			}
			const [left, right] = tableExpressions(select);
			const source = this.#leftSource(left, context);
			const input = left?.subquery && this.#interpretUnion(left.subquery.query, context, child, []);
			const semantics = semanticsOfQuery(tables[0]!.stream, {
				join: right && { right: tables[1]!.stream, type: joinKind!.type, strictness: joinKind!.strictness },
				hasAggregates,
				emitsChangelog: emitsChangelog(select),
				readsAggregation: isAggregated && !source?.window && (input?.aggregatesStream ?? source?.aggregatesStream),
				appendOnly: settings.bool("enforce_append_only"),
			});
			return { tables, left, right, source, sourceColumns: input?.header ?? [], semantics };
		};
		let { tables, left, right, source, sourceColumns, semantics } = resolve();
		const streaming = tables[0]!.stream.streaming;
		if (streaming && (semantics.trackLeft || semantics.trackRight || semantics.output.changelog)) {
			const { inputRewritten, deltaRequired } = trackChanges(select, {
				trackLeft: semantics.trackLeft,
				trackRight: semantics.trackRight,
				changelogOutput: semantics.output.changelog,
				changelogInput: tables[0]!.stream.changelog,
				isSubquery: options.isSubquery,
			});
			if (inputRewritten) ({ tables, left, right, source, sourceColumns, semantics } = resolve());
			if (deltaRequired && required.length && !required.includes(deltaColumn)) required = [...required, deltaColumn];
		}
		const { subquery } = left ?? {};
		const join = right && this.#makeJoin(select, right, tables, context);
		const seekTo = streaming ? settings.string("seek_to") : "";
		const [seekPoint] = parseSeekTo(seekTo, Date.now());
		if (source && seekPoint?.by === "time") addEventTimeCondition(select, seekPoint.point);
		const { changelog } = semantics.input;
		const { emitVersion } = substituteStreamingFunctions(select, { streaming, changelog, window: source?.window }, context);
		if (emitVersion) checkEmitVersion({ streaming, aggregates: hasAggregates });

		const analyze = (tryPrewhere: boolean): SelectUnion | undefined => {
			let viewQuery: SelectUnion | undefined;
			let replaced: TableExpression | undefined;
			if (source?.isView) {
				viewQuery = cloneNode(source.metadata.select!);
				replaced = this.#replaceView(select, viewQuery);
			}
			const { names, pushedDown } = this.#analyzeSelect(select, context, options, {
				...{ tables, source, sourceColumns, join, required },
				changelogInput: semantics.input.changelog,
				changelogOutput: semantics.output.changelog,
			});
			if (replaced) {
				const [first] = tableExpressions(select);
				viewQuery = first!.subquery!.query;
				delete first!.subquery;
				delete first!.alias;
				Object.assign(first!, replaced);
			}
			if (tryPrewhere && source?.canUsePrewhere && !right && source.sizes.size) {
				moveToPrewhere(select, { metadata: source.metadata, columnSizes: source.sizes, queriedColumns: names }, context);
			}
			repeatPrewhere(select);
			if (join && right!.subquery) this.#interpretRight(right!, join, context, child);
			if (streaming && !seekTo) collectSeekPoints(select, tables, context.atThisTime());
			// The subquery is only looked at again if it has new conditions.
			if (subquery && pushedDown) this.#interpretUnion(subquery.query, context, child, []);
			return viewQuery;
		};
		const isFinal = left?.final === true;
		const tryPrewhere = settings.bool("optimize_move_to_prewhere") && (!isFinal || settings.bool("optimize_move_to_prewhere_if_final"));
		let viewQuery = analyze(tryPrewhere);
		let again = false;
		for (const clause of ["prewhere", "where"] as const) {
			const value =
				select[clause] &&
				((settings.bool("join_use_nulls") && right ? undefined : isNeverNull(select[clause], source)) ??
					conditionValue(select[clause], context, join ? [] : sourceColumns));
			if (value === undefined) continue;
			if (value) delete select[clause];
			else select[clause] = { kind: "literal", value: { type: "bool", value: false } };
			again = true;
		}
		if (again) viewQuery = analyze(false) ?? viewQuery;
		const header = select.select.map(resultName);
		const wanted = required.length ? header.filter((name) => required.includes(name)) : header;
		return {
			header: this.#header(select, wanted, outer, required.length || streaming ? select : asked, tables),
			viewQuery,
			semantic: { ...semantics.output, streaming },
			aggregatesStream: streaming && isAggregated && !source?.window,
		};
	}

	/** `TreeRewriter::analyzeSelect`. Gives back the columns that the query reads. */
	#analyzeSelect(
		select: SelectQuery,
		context: ServerContext,
		{ removeDuplicates }: Options,
		{
			tables,
			source,
			sourceColumns,
			join,
			required,
			changelogInput,
			changelogOutput,
		}: {
			tables: readonly TableColumns[];
			source: Source | undefined;
			sourceColumns: readonly NameAndType[];
			join: TableJoin | undefined;
			required: readonly string[];
			changelogInput: boolean;
			changelogOutput: boolean;
		},
	): { names: string[]; pushedDown: boolean } {
		const { settings } = context;
		const columns: NameAndType[] = source ? [...source.metadata.columns] : [...sourceColumns];
		const subcolumns = source ? tables[0]!.hidden : [];
		const isDeltaMade = changelogOutput && analyzeShape(select, context).aggregates;
		if ((isDeltaMade || (source && changelogInput)) && !columns.some(({ name }) => name === deltaColumn)) {
			columns.push({ name: deltaColumn, type: parseType("int8") });
		}
		const names = new Set(columns.map(({ name }) => name));
		if (source) for (const { name } of subcolumns) if (!source.virtuals.some((column) => column.name === name)) names.add(name);
		join?.reset();
		rewritePartitionBy(select, context);
		if (removeDuplicates) renameDuplicatedColumns(select);
		if (settings.bool("optimize_normalize_count_variants")) optimizeCounts(select);
		const right = tables[1];
		if (join && right) join.setJoinedColumns([...right.columns, ...right.hidden], names, tablePrefix(right.table));
		shareJsonValues(select);
		translateQualifiedNames(select, names, tables, right !== undefined && changelogInput);
		optimizeLogicalExpressions(select, context);
		const allNames = new Set(names);
		for (const { name } of join?.joinedColumns ?? []) allNames.add(name);
		const { aliases } = normalizeQuery(select, allNames, context);
		removeUnneededColumns(select, required, removeDuplicates, context);
		this.#replaceScalars(select, context);
		if (settings.bool("legacy_column_name_of_tuple_literal")) markLegacyTuples(select);
		const { changed } = pushPredicatesDown(
			select,
			{
				tables,
				resultNames: (query) =>
					this.#interpretSelect(query, context, { ...topLevel, isSubquery: true, inPlace: false }, []).header.map(({ name }) => name),
			},
			context,
		);
		optimizeConditions(select, aliases, context);
		optimizeQuery(
			select,
			{
				tables,
				metadata: source?.metadata,
				supportsSubcolumns: source !== undefined,
				remote: false,
				...(source && { columnSizes: source.sizes }),
			},
			context,
		);
		const arrayJoin = collectArrayJoin(select, aliases, columns);
		resolveJoinStrictness(select, context);
		const syntax = joinOf(select);
		if (join && syntax) {
			join.kind = syntax.type;
			join.strictness = syntax.strictness;
			join.using = !!syntax.using;
			join.on = !!syntax.on;
			collectJoinKeys(join, syntax, tables, aliases, settings, (on) => conditionValue(on, context));
		}
		const collect = (): string[] => {
			const aggregates = collectAggregates(select, context);
			collectWindowFunctions(select, context);
			markAfterWindow(select);
			const found = this.#requiredColumns(select, columns, subcolumns, arrayJoin.resultToSource, join, source);
			if (aggregates.length || select.groupBy || select.groupingSets) dropTotals(tableExpressions(select)[0]?.subquery?.query);
			// Sets of `IN` are not there yet when the keys are looked at.
			removeConstantKeys(
				select,
				aggregates.length > 0,
				(node) => !/ (NOT )?IN /.test(formatNode(node)) && conditionValue(node, context) !== undefined,
			);
			return found;
		};
		let found = collect();
		if (settings.bool("optimize_respect_aliases") && source) {
			if (replaceAliasColumns(select, source.metadata.columns, arrayJoin, context)) found = collect();
		}
		return { names: found, pushedDown: changed };
	}

	#requiredColumns(
		select: SelectQuery,
		columns: readonly NameAndType[],
		hidden: readonly NameAndType[],
		arrayJoin: ReadonlyMap<string, string>,
		join: TableJoin | undefined,
		source: Source | undefined,
	): string[] {
		const required = collectRequiredColumns(select);
		const wanted = new Set(required.names);
		if (join) {
			const own = new Set([...columns, ...hidden].map(({ name }) => name));
			join.addedColumns.length = 0;
			for (const column of join.joinedColumns) {
				if (!wanted.has(column.name)) continue;
				const inKeys = join.countInKeys(column.name);
				if (own.has(column.name) || (inKeys && required.count(column.name) <= inKeys)) {
					if (!own.has(column.name)) wanted.delete(column.name);
					continue;
				}
				join.addedColumns.push(column);
				wanted.delete(column.name);
			}
			for (const { rightKeys } of join.clauses) for (const key of rightKeys) if (!own.has(key)) wanted.delete(key);
		}
		for (const name of arrayJoin.values()) if (columns.some((column) => column.name === name)) wanted.add(name);
		const known = new Map([...columns, ...hidden].map((column) => [column.name, column]));
		const missing = [...wanted].filter((name) => {
			if (known.has(name)) return false;
			const dot = name.indexOf(".");
			const parent = dot > 0 ? known.get(name.slice(0, dot)) : undefined;
			return !parent || !["json", "object", "dynamic", "variant", "tuple", "map"].includes(parent.type.id);
		});
		if (missing.length) {
			const names = orderForErrors(required.names, (name) => missing.includes(name));
			throw new DbError(
				"UNKNOWN_IDENTIFIER",
				`Missing columns: ${names.missing.map((name) => `'${name}'`).join(" ")} while processing query: '${formatNode(select, { multiline: true })}', required columns: ${names.required.map((name) => `'${name}'`).join(" ")}`,
			);
		}
		if (!wanted.size && source) {
			const sized = columns.filter(({ name }) => source.sizes.has(name));
			const smallest = sized.reduce<NameAndType | undefined>(
				(best, column) => (best && source.sizes.get(best.name)!.compressed <= source.sizes.get(column.name)!.compressed ? best : column),
				undefined,
			);
			if (smallest) wanted.add(smallest.name);
		}
		return [...wanted];
	}

	/** The query on the right of a join only computes what is needed. */
	#interpretRight(right: TableExpression, join: TableJoin, context: ServerContext, options: Options): void {
		const computed = new Set<string>();
		const needed = new Set<string>();
		const joined = new Set(join.joinedColumns.map(({ name }) => name));
		for (const expression of join.rightExpressions) {
			for (const name of collectRequiredColumns(expression).names) if (joined.has(name)) needed.add(name);
			if (expression.kind === "function" || expression.alias) computed.add(aliasOrColumnName(expression));
			if (expression.kind === "function") computed.add(columnName(expression));
		}
		const names = join.requiredColumns(computed, needed).map(([name]) => name);
		this.#interpretUnion(right.subquery!.query, context, { ...options, removeDuplicates: true, allColumns: true }, names);
	}

	#makeJoin(select: SelectQuery, right: TableExpression, tables: readonly TableColumns[], context: ServerContext): TableJoin {
		const { settings } = context;
		const join = new TableJoin(settings);
		join.tables = tables;
		const syntax = joinOf(select)!;
		if (settings.bool("enable_optimize_predicate_expression")) {
			const { table, alias } = right;
			const isJoinTable = table && this.#source(right, context).engine === "Join";
			if (table?.parts.length === 1 && !isJoinTable && !alias && syntax.type !== "cross" && syntax.strictness !== "asof") {
				const query: SelectQuery = {
					kind: "select",
					select: [{ kind: "asterisk" }],
					from: [{ kind: "table", table: { kind: "table_expression", table } }],
				};
				right.subquery = { kind: "subquery", query: { kind: "union", queries: [query], modes: [] } };
				right.alias = table.parts[0]!;
				delete right.table;
			}
		}
		return join;
	}

	#leftSource(left: TableExpression | undefined, context: ServerContext): Source | undefined {
		if (left?.func && /^(file|url|remote|s3|cluster|input|format)$/i.test(left.func.name)) nameArguments(left.func);
		if (!left) return this.#source({ kind: "table_expression", table: { kind: "identifier", parts: ["system", "one"] } }, context);
		return left.subquery ? undefined : this.#source(left, context);
	}

	#source({ table, func }: TableExpression, context: ServerContext): Source {
		const text = table ? formatNode(table) : formatNode(func!);
		const key = text;
		let source = this.#sources.get(key);
		if (!source) {
			source = this.#load(table ? text : plainText(func!), table?.parts, context);
			this.#sources.set(key, source);
		}
		return source;
	}

	#load(text: string, parts: readonly string[] | undefined, context: ServerContext): Source {
		const columns = new ColumnsDescription(
			context.ask(`DESCRIBE ${parts ? parts.map(backQuote).join(".") : text}`).map(([name, type, kind, expression, comment]) => ({
				name: name!,
				type: parseType(type!),
				defaultKind: (kind!.toLowerCase() || undefined) as DefaultKind | undefined,
				defaultExpression: expression ? parseExpression(expression) : undefined,
				comment: comment ?? "",
			})),
		);
		const base: TableMetadata = { columns, comment: "", settings: [], version: 0 };
		const none = { virtuals: [], sizes: new Map(), proxiesQuery: false, isView: false, canUsePrewhere: false };
		if (!parts)
			return { engine: "function", metadata: base, ...none, proxiesQuery: /^\w+\(\s*\(/.test(text), ...this.#streamOf(text, context) };
		const database = parts.length > 1 ? parts.at(-2)! : this.#database;
		const where = `database = ${quote(database)} AND`;
		const [found] = context.ask(
			`SELECT engine, sorting_key, create_table_query FROM system.tables WHERE ${where} name = ${quote(parts.at(-1)!)}`,
		);
		const [engine = "", sortingKey = "", definition = ""] = found ?? [];
		const isMergeTree = /MergeTree$|^Stream$/.test(engine);
		const sizes = new Map<string, ColumnSize>();
		if (isMergeTree) {
			const rows = context.ask(
				`SELECT name, data_compressed_bytes, data_uncompressed_bytes FROM system.columns WHERE ${where} table = ${quote(parts.at(-1)!)}`,
			);
			// Small parts do not know the sizes of their columns, but they count.
			const [[partCount = "0"] = []] = context.ask(
				`SELECT count() FROM system.parts WHERE ${where} table = ${quote(parts.at(-1)!)} AND active`,
			);
			if (partCount !== "0") {
				for (const [name, compressed, uncompressed] of rows) {
					sizes.set(name!, { compressed: Number(compressed), uncompressed: Number(uncompressed) } as ColumnSize);
				}
			}
		}
		const expressions = keyList(sortingKey);
		const sortingKeys = {
			definition: expressions[0]!,
			expressions,
			names: expressions.map(columnName),
			types: [],
			actions: { requiredNames: expressions.flatMap((node) => [...collectRequiredColumns(node).names]) },
		} as unknown as KeyDescription;
		const key = expressions.length && { sortingKey: sortingKeys, primaryKey: sortingKeys };
		const created: Partial<CreateQuery> = definition ? (parseStatement(definition) as CreateQuery) : {};
		const metadata: TableMetadata = {
			...base,
			...key,
			constraints: constraintsOf(created),
			select: engine === "View" ? created.select : undefined,
		};
		const semantic = semanticOf(storageSemantic(definition), this.#streaming && (engine === "Stream" || engine === "MaterializedView"));
		const virtuals = Object.entries(virtualColumns).map(([name, type]) => ({ name, type: parseType(type) }));
		return {
			engine,
			metadata,
			virtuals: isMergeTree
				? virtuals.filter(({ name }) => name !== deltaColumn || (this.#streaming && semantic.storage !== "append"))
				: [],
			sizes,
			proxiesQuery: false,
			isView: engine === "View",
			canUsePrewhere: isMergeTree,
			semantic,
			...(engine === "View" && this.#streaming && this.#viewSemantic(cloneNode(created.select!), context)),
		};
	}

	#viewSemantic(query: SelectUnion, context: ServerContext): Pick<Source, "semantic" | "aggregatesStream"> {
		const { semantic, aggregatesStream } = this.#describe(query, context);
		return { semantic, aggregatesStream };
	}

	/** What a table function makes of its table: `tumble(…)`, `changelog(…)`, `table(…)`. */
	#streamOf(text: string, context: ServerContext): Pick<Source, "semantic" | "window"> {
		const [, name = "", inner = ""] = /^(\w+)\(\s*(\w+\(.*?\)|[\w.`]+)/s.exec(text) ?? [];
		if (!["tumble", "hop", "session", "changelog", "dedup", "table"].includes(name) || !this.#streaming) {
			return { semantic: semanticOf("append", false) };
		}
		const node = parseExpression(inner);
		const { semantic, window } = this.#source(
			node.kind === "function" ? { kind: "table_expression", func: node } : { kind: "table_expression", table: node as Identifier },
			context,
		);
		return {
			semantic: semanticOf(name === "changelog" ? "changelog" : semantic.storage, semantic.streaming && name !== "table"),
			window: windows[name] ?? window,
		};
	}

	#resolve(select: SelectQuery, context: ServerContext, options: Options): StreamColumns[] {
		const { settings } = context;
		const expressions = tableExpressions(select);
		if (!expressions.length) {
			const one = this.#describeTable({ kind: "table_expression", table: identifier("system.one") }, context, options);
			return [{ ...one, table: { database: "", table: "", alias: "" } }];
		}
		const tables = expressions.map((expression) => this.#describeTable(expression, context, options));
		if (settings.bool("joined_subquery_requires_alias") && tables.length > 1) {
			const nameless = tables.findIndex(({ table }) => !table.table && !table.alias);
			if (nameless >= 0) {
				const { subquery, func } = expressions[nameless]!;
				throw new DbError(
					"ALIAS_REQUIRED",
					"No alias for subquery or table function in JOIN (set joined_subquery_requires_alias=0 to disable restriction). " +
						`While processing '${formatNode(subquery ?? func!)}'`,
				);
			}
		}
		return tables;
	}

	#describeTable(expression: TableExpression, context: ServerContext, options: Options): StreamColumns {
		const { settings } = context;
		const { table, subquery, alias = "" } = expression;
		const name: TableAlias = { database: "", table: "", alias };
		const parts = (columns: readonly NameAndType[]): NameAndType[] =>
			columns.flatMap((column) => subcolumnsOf(column.type).map((part) => ({ name: `${column.name}.${part.name}`, type: part.type })));
		if (subquery) {
			const { header, semantic } = this.#describe(subquery.query, context);
			const columns = uniqueColumns(header);
			return {
				stream: semantic,
				table: subquery.cteName ? { ...name, database: this.#database, table: subquery.cteName } : name,
				columns,
				get hidden() {
					return parts(columns);
				},
				alias: [],
				materialized: [],
			};
		}
		const { metadata, virtuals, proxiesQuery, semantic } = this.#source(expression, context);
		const plain = (list: Iterable<NameAndType>): NameAndType[] => Array.from(list, (column) => ({ name: column.name, type: column.type }));
		const materialized = plain(metadata.columns.materialized);
		const aliases = plain(metadata.columns.aliases);
		const all = plain(metadata.columns.ordinary);
		const withSequence = settings.bool("asterisk_include_tp_sn_column");
		const withReserved = settings.bool("asterisk_include_reserved_columns");
		const isHidden = (column: NameAndType): boolean =>
			!proxiesQuery && (column.name === sequenceColumn ? !withSequence : !withReserved && reservedColumns.has(column.name));
		const columns = all.filter((column) => !isHidden(column));
		const id = table && { database: table.parts.length > 1 ? table.parts.at(-2)! : this.#database, table: table.parts.at(-1)! };
		return {
			stream: { ...semantic, streaming: semantic.streaming && settings.string("query_mode") !== "table" },
			table: { ...name, ...id },
			columns,
			hidden: [...materialized, ...aliases, ...virtuals, ...all.filter(isHidden), ...parts(columns)],
			alias: options.allColumns || settings.bool("asterisk_include_alias_columns") ? aliases : [],
			materialized: options.allColumns || settings.bool("asterisk_include_materialized_columns") ? materialized : [],
		};
	}

	/** Scalar subqueries become constants; without being computed they have the default value of their type. */
	#replaceScalars(select: SelectQuery, context: ServerContext): void {
		const passed = new Set<Expression>();
		for (const item of select.with ?? []) if (item.kind === "with_subquery") passed.add(item.query);
		const replaced = new Set<object>();
		rewrite(
			select,
			(node) => {
				if (node.kind === "function" && isInOperator(node.name) && node.args[1]?.kind === "subquery") passed.add(node.args[1]);
				if (node.kind !== "subquery" || passed.has(node)) return node;
				const { header } = this.#describe(node.query, context);
				const [query] = node.query.queries;
				const values = header.map(({ type }, i): LiteralValue => {
					const expression = query?.kind === "select" ? query.select[i] : undefined;
					if (expression) {
						try {
							const { value, type: own } = context.evaluate(expression);
							const literal = valueToLiteral(value, own);
							if (literal) return literal;
						} catch {
							// Its value depends on rows.
						}
					}
					return valueToLiteral(type.defaultValue(), type) ?? { type: "string", value: emptyValue(type.name) };
				});
				const [first] = header;
				let type = header.length === 1 ? first!.type : new TupleType(header.map((column) => column.type));
				if (header.length === 1 && type.id !== "nullable" && type.canBeNullable) type = new NullableType(type);
				const literal: Expression = { kind: "literal", value: header.length === 1 ? values[0]! : { type: "tuple", value: values } };
				const result = call("identity", castTo(literal, type.name));
				if (node.alias) result.alias = node.alias;
				if (node.preferAlias) result.preferAlias = true;
				replaced.add(result);
				return result;
			},
			{ enter: (_, parent) => !replaced.has(parent) },
		);
	}
}

const emptyValue = (type: string): string =>
	/^decimal/.test(type) ? "0" : /uuid/.test(type) ? "00000000-0000-0000-0000-000000000000" : "";

/** Columns that are not nullable have no nulls. */
function isNeverNull(node: Expression, source: Source | undefined): boolean | undefined {
	if (node.kind !== "function" || !["is_null", "is_not_null"].includes(node.name) || node.args[0]?.kind !== "identifier") return undefined;
	const name = columnName(node.args[0]);
	const column = [...(source?.metadata.columns ?? [])].find((candidate) => candidate.name === name);
	return column && !/^(low_cardinality\()?nullable|^variant|^dynamic/.test(column.type.name) ? node.name === "is_not_null" : undefined;
}

/** `true` or `false` if a condition is the same for all rows. */
function conditionValue(node: Expression, context: ServerContext, columns: readonly QueryColumn[] = []): boolean | undefined {
	if (node.kind === "literal" && node.value.type === "null") return false;
	if (node.kind === "function" && ["and", "or"].includes(node.name)) {
		const deciding = node.name === "or";
		if (node.args.some((argument) => conditionValue(argument, context, columns) === deciding)) return deciding;
	}
	if (/\bIN \([A-Za-z_`]\w*`?\)/.test(formatNode(node))) return undefined;
	const constants = new Map(columns.map(({ name, fixed }) => [name, fixed]));
	const constantOf = (child: Expression): Expression | undefined => {
		const found = child.kind === "identifier" ? constants.get(columnName(child)) : undefined;
		return found && ({ ...cloneNode(found), alias: undefined } as Expression);
	};
	const filled = rewrite(cloneNode(node), (child) => constantOf(child) ?? child, {
		bottomUp: true,
	});
	if (collectRequiredColumns(filled).names.size) return undefined;
	try {
		const { value } = context.evaluate(filled);
		return value !== null && Boolean(Number(value));
	} catch {
		return undefined;
	}
}

function constraintsOf(created: Partial<CreateQuery>): ConstraintDescription[] | undefined {
	return created.columns?.constraints?.map(
		(definition) =>
			({ name: definition.name, mode: definition.type, expression: definition.expression, definition }) as unknown as ConstraintDescription,
	);
}

/** Table functions take names for strings. */
function nameArguments(func: FunctionCall): void {
	func.args = func.args.map((node) =>
		node.kind === "identifier" ? { kind: "literal", value: { type: "string", value: node.parts.join(".") } } : node,
	);
}

/** Totals of a query are of no use if its rows are aggregated again. */
function dropTotals(query: SelectQuery | SelectUnion | undefined): void {
	if (query?.kind === "union") query.queries.forEach(dropTotals);
	else if (query) delete query.withTotals;
}

/** The analysis of the aggregation leaves constants out of `GROUP BY`. */
function removeConstantKeys(select: SelectQuery, hasAggregates: boolean, isConstant: (node: Expression) => boolean): void {
	const keys = select.groupBy;
	if (!keys || select.groupingSets) return;
	for (let i = 0; i < keys.length; ) {
		if ((!hasAggregates && keys.length === 1) || !isConstant(keys[i]!)) i++;
		else {
			const last = keys.pop()!;
			if (i < keys.length) keys[i] = last;
		}
	}
	if (!keys.length) delete select.groupBy;
}

export function applySettings(settings: Settings, changes: readonly { name: string; value: unknown }[]): void {
	for (const { name, value } of changes) settings.set(name, settingText(value));
}

function settingText(value: unknown): string {
	const literal = value as { kind?: string; type?: string; value: unknown };
	const inner = literal.kind === "literal" ? (literal.value as { value: unknown }) : literal;
	return String(inner.value === true ? 1 : inner.value === false ? 0 : (inner.value ?? ""));
}
