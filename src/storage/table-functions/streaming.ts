import type { Header, NameAndType } from "../../common/block.ts";
import { DbError } from "../../common/errors.ts";
import type { QueryContext } from "../../interpreter/context.ts";
import { getTable, resolveTableId, tableOfCall } from "../../interpreter/find-table.ts";
import { describeQuery } from "../../interpreter/query.ts";
import { resolveExpressions } from "../../interpreter/resolve.ts";
import {
	hopArguments,
	intervalCall,
	intervalOf,
	type StreamSemantic,
	sessionArguments,
	tumbleArguments,
	withUnitOf,
} from "../../interpreter/rewrite/index.ts";
import { QueryRewriteContext } from "../../interpreter/rewrite-context.ts";
import { identifier } from "../../interpreter/tree.ts";
import type { Expression, FunctionCall, SelectUnion } from "../../parser/ast.ts";
import { cloneNode, formatNode } from "../../parser/index.ts";
import { sessionEnd, sessionStart, timestampColumn, windowEnd, windowStart } from "../../streaming/names.ts";
import type { TimestampExpression } from "../../streaming/timestamp.ts";
import type { WindowSizes } from "../../streaming/windows.ts";
import { isDateTime, isDateTime64, types } from "../../types/index.ts";
import { type ColumnDescription, ColumnsDescription } from "../columns.ts";
import { type ProxyArguments, type ProxyFunction, type ProxyOptions, ProxyTable } from "../proxy-table.ts";
import { nameOf, nameWithUuid, type StreamFacts, Table, type TableId } from "../table.ts";
import { isMaterializedView } from "../view-kinds.ts";
import { registerTableFunctions, type TableFunction } from "./registry.ts";

/** `table`, `tumble`, `hop`, `session`, `dedup`, `changelog` and `rowify`, which stand around a stream, a view, a query or each other. */

const eventTime = "_tp_time";
/** A session may be this many times as long as its timeout if nothing else is said. */
const longestSession = 5n;

/** What the first argument of a function is. */
interface Source {
	readonly id: TableId;
	readonly source: Table | SelectUnion;
	readonly inner?: ProxyTable | undefined;
	/** False if a function inside, such as `table`, reads just what is there. */
	readonly streaming?: boolean | undefined;
}

async function findSource(argument: Expression, context: QueryContext): Promise<Source> {
	if (argument.kind === "subquery") {
		return { id: { database: context.currentDatabase, name: argument.cteName ?? "" }, source: argument.query };
	}
	if (argument.kind === "function") {
		const table = await tableOfCall(argument, context);
		if (!(table instanceof ProxyTable)) return { id: table.id, source: table };
		return { id: table.id, source: table.options.source, inner: table, streaming: table.options.streaming };
	}
	if (argument.kind === "identifier") {
		const table = getTable(resolveTableId(argument, context), context);
		return { id: table.id, source: table };
	}
	throw new DbError("BAD_ARGUMENTS", `First argument '${formatNode(argument)}' must be stream name`);
}

/** The table or query that a function is put around, with its columns. */
type Described = Pick<ProxyOptions, "columns" | "source" | "inner" | "semantic" | "streaming" | "aggregates"> & { readonly id: TableId };

async function describeSource(func: ProxyFunction, found: Source, context: QueryContext): Promise<Described> {
	const { source, inner, id } = found;
	const described = (columns: ColumnsDescription, facts: StreamFacts) => ({
		id,
		source,
		inner,
		columns,
		semantic: facts,
		streaming: found.streaming ?? facts.streaming,
		aggregates: facts.aggregates,
	});
	if (inner) return described(inner.options.columns, inner.facts(context));
	const query = source instanceof Table ? source.inlineQuery : source;
	if (query) {
		const { header, facts } = await describeQuery(query, formatNode(query), context, { removeDuplicates: !(source instanceof Table) });
		return described(ColumnsDescription.of(header), facts);
	}
	const table = source as Table;
	if (!table.features.streaming) {
		throw new DbError("NOT_IMPLEMENTED", `Doesn't support apply ${func} to storage '${table.engine}'`);
	}
	return described(table.queryMetadata.columns, await table.facts(context));
}

function add(columns: ColumnsDescription, added: Header): ColumnsDescription {
	for (const { name } of added) {
		if (columns.has(name)) throw new DbError("ILLEGAL_COLUMN", `Cannot add column ${name}: column with this name already exists`);
	}
	return new ColumnsDescription([...columns, ...added.map(({ name, type }): ColumnDescription => ({ name, type, comment: "" }))]);
}

/** Prepares the arguments behind the table. `added` gives the columns that the function makes out of them. */
async function analyzeArguments(
	args: readonly Expression[],
	{ columns, source, inner }: Described,
	context: QueryContext,
	added: (results: Header) => Header,
	/** What errors show as the arguments. */
	shown: readonly Expression[] = args,
): Promise<ProxyArguments> {
	const table = inner ?? (source instanceof Table ? source : undefined);
	const { actions, required } = await resolveExpressions(args.map(cloneNode), [...columns], context, new QueryRewriteContext(context), {
		table,
		aliases: true,
		project: true,
		text: shown.map((node) => formatNode(node)).join(", "),
	});
	const results = actions.outputs.map(({ name, type }): NameAndType => ({ name, type }));
	return { actions, columns: results, inputs: required.map(({ name }) => name), added: added(results) };
}

const nowFunctions: Readonly<Record<string, string>> = { now: "__streaming_now", now64: "__streaming_now64" };

async function analyzeTime(expression: FunctionCall, described: Described, context: QueryContext): Promise<TimestampExpression> {
	const call = cloneNode(expression);
	call.name = nowFunctions[call.name] ?? call.name;
	call.alias = timestampColumn;
	const { actions, inputs, columns } = await analyzeArguments([call], described, context, () => []);
	const { type } = columns[0]!;
	if (!isDateTime(type) && !isDateTime64(type)) {
		throw new DbError(
			"BAD_ARGUMENTS",
			`The resulting type of time column expression shall be datetime or datetime64. Current type: ${type.name}`,
		);
	}
	return { actions, inputs, isNow: Object.values(nowFunctions).includes(call.name) };
}

/** Arguments of a window function in one form, whichever it is. */
interface WindowArguments {
	readonly table: Expression;
	readonly time: Expression | undefined;
	readonly sizes: WindowSizes;
	/** Conditions of `session`. */
	readonly conditions: readonly Expression[];
	/** All that stands behind the time. */
	readonly shown: readonly Expression[];
}

const truth = (value: boolean): Expression => ({ kind: "literal", value: { type: "bool", value } });

function windowArguments(call: FunctionCall): WindowArguments {
	if (call.name === "tumble") {
		const { table, time, size, timeZone } = tumbleArguments(call);
		return { table, time, sizes: { kind: "tumble", size, timeZone }, conditions: [], shown: [size, ...(timeZone ? [timeZone] : [])] };
	}
	if (call.name === "hop") {
		const { table, time, step, size, timeZone } = hopArguments(call);
		const [slide, length] = [intervalOf(step), intervalOf(size)];
		const sizes = { kind: "hop", slide: withUnitOf(step, slide, length), size: withUnitOf(size, length, slide), timeZone } as const;
		return { table, time, sizes, conditions: [], shown: [sizes.slide, sizes.size, ...(timeZone ? [timeZone] : [])] };
	}
	const { table, time, timeout, maxSize, range } = sessionArguments(call);
	const pause = intervalOf(timeout);
	const longest = maxSize ?? intervalCall(pause.count * longestSession, pause.unit);
	const size = intervalOf(longest);
	const sizes = {
		kind: "session",
		timeout: withUnitOf(timeout, pause, size),
		longest: withUnitOf(longest, size, pause),
		includeStart: range?.includeStart ?? true,
		includeEnd: range?.includeEnd ?? true,
	} as const;
	const start = { ...cloneNode(range?.start ?? truth(true)), alias: sessionStart } as Expression;
	const end = { ...cloneNode(range?.end ?? truth(false)), alias: sessionEnd } as Expression;
	const shown = [sizes.timeout, sizes.longest, start, truth(sizes.includeStart), end, truth(sizes.includeEnd)];
	return { table, time, sizes, conditions: [start, end], shown };
}

const windowFunction = (func: "tumble" | "hop" | "session"): TableFunction => ({
	name: func,
	async execute(call, context) {
		const { table, time, sizes, conditions, shown } = windowArguments(call);
		const found = await findSource(table, context);
		let described = await describeSource(func, found, context);
		let expression = time;
		if (!expression && found.source instanceof Table) {
			// The event time of an external stream can be computed from its columns.
			const column = found.source.metadata.columns.get(eventTime);
			if (column?.defaultKind === "alias") expression = column.defaultExpression;
		}
		const isComputed = expression !== undefined && expression.kind !== "identifier";
		const timestamp = isComputed ? await analyzeTime(expression as FunctionCall, described, context) : undefined;
		if (timestamp) {
			const { type } = timestamp.actions.outputs[0]!;
			described = { ...described, columns: add(described.columns, [{ name: timestampColumn, type }]) };
		}
		const timeColumn = timestamp ? identifier(timestampColumn) : (expression ?? identifier(eventTime));
		const added = ([first, start, end]: Header): Header => [
			{ name: windowStart, type: first!.type },
			{ name: windowEnd, type: first!.type },
			...(start && end ? [start, end] : []),
		];
		const args = await analyzeArguments([timeColumn, ...conditions], described, context, added, [timeColumn, ...shown]);
		const { id, ...options } = described;
		return new ProxyTable(id, { ...options, func, columns: add(options.columns, args.added), args, time: timestamp, window: sizes });
	},
});

const plainTable: TableFunction = {
	name: "table",
	async execute({ args }, context) {
		if (args.length !== 1) {
			throw new DbError("NUMBER_OF_ARGUMENTS_DOESNT_MATCH", "Function 'table' requires only 1 stream parameter");
		}
		const found = await findSource(args[0]!, context);
		const { id, source, inner } = found;
		const name = nameOf(id);
		const proxy = (columns: ColumnsDescription, semantic: StreamSemantic) =>
			new ProxyTable(id, { func: "table", source, inner, columns, semantic, streaming: false });
		if (inner) return proxy(inner.options.columns, inner.facts(context));
		const query = source instanceof Table ? source.inlineQuery : source;
		if (query) {
			const isView = source instanceof Table;
			const { header, facts, hasAggregation } = await describeQuery(query, formatNode(query), context, { removeDuplicates: !isView });
			if (hasAggregation) {
				const text = isView ? `view on non-aggregation query '${nameWithUuid(id)}'` : `subquery on non-aggregation query '${name}' `;
				throw new DbError("BAD_ARGUMENTS", `table function only can be applied to ${text}`);
			}
			return proxy(isView ? source.metadata.columns : ColumnsDescription.of(header), facts);
		}
		const table = source as Table;
		// A view can write into a table that is no stream.
		if (!table.features.streaming && !isMaterializedView(table.definition?.object)) {
			throw new DbError("BAD_ARGUMENTS", `table function can't be applied to ${table.engine} '${name}'`);
		}
		return proxy(table.queryMetadata.columns, await table.facts(context));
	},
};

const dedupHelp =
	"Function 'dedup' requires at least 2 parameters. The deduplication key column parameters shall not be constant. " +
	"The `timeout` optional parameter shall be constant interval seconds like `10s` if present, and the last optional limit parameter " +
	"shall be integer constant if present. " +
	"For example, dedup(test, id, 1s, 1000). dedup(stream, column1[, column2, ..., [timeout, [limit]]])";

const isSeconds = (node: Expression): node is FunctionCall => node.kind === "function" && node.name === "to_interval_second";

/** The seconds of a timeout, below 1 if there is none. */
function timeoutOf({ args: [seconds] }: FunctionCall): number {
	const value = seconds?.kind === "literal" ? seconds.value : undefined;
	return value?.type === "uint64" || value?.type === "int64" ? Number(value.value) : 0;
}

function dedupArguments(args: readonly Expression[]) {
	if (args.length < 2) throw new DbError("TOO_FEW_ARGUMENTS_FOR_FUNCTION", dedupHelp);
	const keys = args.slice(1);
	let timeout = 0;
	let limit = 10_000;
	const last = keys.at(-1)!;
	if (args.length > 3 && last.kind === "literal" && (last.value.type === "uint64" || last.value.type === "int64")) {
		limit = Number(BigInt.asUintN(32, BigInt(last.value.value)));
		keys.pop();
	}
	if (args.length > 2 && isSeconds(keys.at(-1)!)) timeout = timeoutOf(keys.pop() as FunctionCall);
	if (!keys.every(({ kind }) => kind === "function" || kind === "identifier")) throw new DbError("BAD_ARGUMENTS", dedupHelp);
	return { keys, timeout, limit };
}

const dedup: TableFunction = {
	name: "dedup",
	async execute({ args }, context) {
		const { keys, timeout, limit } = dedupArguments(args);
		const { id, ...options } = await describeSource("dedup", await findSource(args[0]!, context), context);
		const analyzed = await analyzeArguments(keys, { id, ...options }, context, () => []);
		return new ProxyTable(id, { ...options, func: "dedup", args: analyzed, dedup: { timeout, limit } });
	},
};

const changelogHelp =
	"Function 'changelog' requires at least 1 parameter. Usage : changelog(stream[, [key_col1[, key_col2, [...]], version_column], " +
	"drop_late_rows). When `drop_late_rows` is true, either primary key columns and version column are implicitly deduced " +
	"(for example for versioned_vk stream or require users to explicitly specify the primary key columns and version column. " +
	"Examples: changelog(versioned_kv, true) or changelog(append, key_col1, key_col2, version_column, true)";

function changelogArguments(args: readonly Expression[]) {
	if (args.length === 0) throw new DbError("NUMBER_OF_ARGUMENTS_DOESNT_MATCH", changelogHelp);
	const keys = args.slice(1);
	let dropLateRows: boolean | undefined;
	const last = keys.at(-1);
	if (last?.kind === "literal") {
		if (last.value.type !== "bool") throw new DbError("BAD_ARGUMENTS", changelogHelp);
		dropLateRows = last.value.value;
		keys.pop();
	}
	if (!keys.every(({ kind }) => kind === "identifier")) throw new DbError("BAD_ARGUMENTS", changelogHelp);
	return { keys, dropLateRows };
}

const changelog: TableFunction = {
	name: "changelog",
	async execute({ args }, context) {
		const { keys, dropLateRows } = changelogArguments(args);
		const { id, ...options } = await describeSource("changelog", await findSource(args[0]!, context), context);
		if (!options.streaming) {
			throw new DbError("UNSUPPORTED", "`changelog` table function doesn't supports historical stream yet");
		}
		if (options.semantic.storage === "changelog_kv") {
			throw new DbError("UNSUPPORTED", "`changelog` table function doesn't support changelog stream yet");
		}
		const hasKeys = ["versioned_kv", "mutable"].includes(options.semantic.storage);
		if (hasKeys ? keys.length > 0 : keys.length < (dropLateRows ? 2 : 1)) {
			throw new DbError("NUMBER_OF_ARGUMENTS_DOESNT_MATCH", changelogHelp);
		}
		const analyzed = await analyzeArguments(keys, { id, ...options }, context, () => [{ name: "_tp_delta", type: types.int8 }]);
		const columns = add(options.columns, analyzed.added);
		return new ProxyTable(id, { ...options, func: "changelog", columns, args: analyzed, dropLateRows });
	},
};

const rowify: TableFunction = {
	name: "rowify",
	async execute({ args }, context) {
		if (args.length !== 1) {
			throw new DbError(
				"NUMBER_OF_ARGUMENTS_DOESNT_MATCH",
				"Function 'rowify' requires exactly 1 parameter: the source stream or table. This function splits batch input into separate rows output. " +
					"For example, rowify(my_stream). Usage: SELECT sum(x) FROM rowify(stream) EMIT ON UPDATE;",
			);
		}
		const { id, ...options } = await describeSource("rowify", await findSource(args[0]!, context), context);
		return new ProxyTable(id, { ...options, func: "rowify" });
	},
};

registerTableFunctions(plainTable, windowFunction("tumble"), windowFunction("hop"), windowFunction("session"), dedup, changelog, rowify);
