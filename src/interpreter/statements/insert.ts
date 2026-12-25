import { type Column, ColumnConst } from "../../columns/index.ts";
import type { Block, Header } from "../../common/block.ts";
import { stringToBytes } from "../../common/bstr.ts";
import { DbError } from "../../common/errors.ts";
import type { MissingValues } from "../../formats/missing-values.ts";
import { readBlocks } from "../../formats/read-blocks.ts";
import { whenReady } from "../../functions/not-ready.ts";
import type { Expression, FunctionCall, InsertQuery, SelectUnion } from "../../parser/ast.ts";
import { backQuoteIfNeeded, formatNode, walk } from "../../parser/index.ts";
import { Chunk } from "../../processors/chunk.ts";
import { PipelineGraph } from "../../processors/pipeline-graph.ts";
import type { PlanStep } from "../../processors/plan.ts";
import { checkArguments } from "../../processors/steps/expression.ts";
import { formatSettingsFrom } from "../../serialization/index.ts";
import { ColumnsDescription } from "../../storage/columns.ts";
import { CellDefaults } from "../../storage/defaults.ts";
import type { Table } from "../../storage/table.ts";
import { ChunkQueue, type InputTable } from "../../storage/table-functions/input.ts";
import { withNull } from "../../types/subcolumns.ts";
import { castColumn } from "../cast.ts";
import type { QueryContext } from "../context.ts";
import { registerStatement } from "../execute.ts";
import { getTable, runTableFunction } from "../find-table.ts";
import { inputParams } from "../input-params.ts";
import { canBeNull } from "../literal.ts";
import { describeQuery, interpretQuery } from "../query.ts";
import { checkExecMode, keepStates } from "../resumable.ts";
import { completePlan, startPlan } from "../run-query.ts";
import { insertedColumns, TableWriter } from "../table-writer.ts";
import { nothing, targetId } from "./common.ts";

async function findTarget(query: InsertQuery, context: QueryContext): Promise<Table> {
	const { tableFunction, select } = query;
	if (!tableFunction) return getTable(targetId(query, context), context);
	return runTableFunction(tableFunction, context, {
		isTarget: true,
		columns: select && (async () => ColumnsDescription.of((await describeQuery(select, formatNode(select), context.child(), {})).header)),
	});
}

/** An `INSERT` that waits for its rows. */
export interface RunningInsert {
	/** Columns that blocks must have. */
	readonly header: Header;
	/** What the rows are for: the table, or what stands for `input(…)`. */
	readonly table: Table;
	/** `FORMAT` of the statement. */
	readonly format: string;
	/** Called when all rows are written, or with the error that ends it. */
	onEnd: ((error?: unknown) => void) | undefined;
	/** Adds rows with the columns of {@link header}. Cells that are `missing` get the default of their column. */
	write(block: Block, missing?: MissingValues): Promise<void>;
	/** Adds the rows that are written in a format. Pieces may end anywhere. */
	read(format: string, input: Iterable<Uint8Array> | AsyncIterable<Uint8Array>): Promise<void>;
	finish(): Promise<void>;
	abort(error: unknown): void;
}

const chunkOf = ({ columns, rows }: Block): Chunk =>
	new Chunk(
		columns.map(({ column }) => column),
		rows,
	);

/** Writes the rows as they are. */
class TableInsert implements RunningInsert {
	readonly header: Header;
	readonly table: Table;
	readonly format: string;
	readonly #writer: TableWriter;
	readonly #cells: CellDefaults;
	readonly #context: QueryContext;
	onEnd: ((error?: unknown) => void) | undefined;

	constructor(table: Table, writer: TableWriter, format: string, context: QueryContext) {
		this.table = table;
		this.format = format;
		this.header = writer.header;
		this.#writer = writer;
		this.#context = context;
		this.#cells = new CellDefaults(writer.header, table.metadata.columns, context);
	}

	async write(block: Block, missing?: MissingValues): Promise<void> {
		await this.#writer.write(chunkOf(missing ? await whenReady(() => this.#cells.fill(block, missing)) : block));
	}

	async read(format: string, input: Iterable<Uint8Array> | AsyncIterable<Uint8Array>): Promise<void> {
		const settings = formatSettingsFrom(this.#context.settings);
		const fillsCells = this.#context.settings.bool("input_format_defaults_for_omitted_fields");
		for await (const { block, missing } of readBlocks(format, this.header, input, settings, inputParams(this.#context))) {
			await this.write(block, fillsCells ? missing : undefined);
		}
	}

	async finish(): Promise<void> {
		await this.#writer.finish();
		this.onEnd?.();
	}

	abort(error: unknown): void {
		this.onEnd?.(error);
		this.#writer.abort(error);
	}
}

/** Gives the rows to the query of `INSERT … SELECT … FROM input(…)`, which runs meanwhile. */
class InputInsert implements RunningInsert {
	readonly header: Header;
	readonly table: InputTable;
	readonly format: string;
	readonly #rows: ChunkQueue;
	readonly #context: QueryContext;
	readonly #running: Promise<void>;
	#failure: { readonly error: unknown } | undefined;
	onEnd: ((error?: unknown) => void) | undefined;

	constructor(table: InputTable, rows: ChunkQueue, running: Promise<void>, format: string, context: QueryContext) {
		this.table = table;
		this.format = format;
		this.header = table.metadata.columns.physical.map(({ name, type }) => ({ name, type }));
		this.#rows = rows;
		this.#context = context;
		this.#running = running.then(
			() => rows.close(),
			(error) => {
				this.#failure = { error };
				rows.close();
			},
		);
	}

	#check(): void {
		if (this.#failure) throw this.#failure.error;
	}

	async write(block: Block): Promise<void> {
		this.#check();
		if (block.rows > 0) await this.#rows.put(chunkOf(block));
		this.#check();
	}

	async read(format: string, input: Iterable<Uint8Array> | AsyncIterable<Uint8Array>): Promise<void> {
		const settings = formatSettingsFrom(this.#context.settings);
		for await (const { block } of readBlocks(format, this.header, input, settings, inputParams(this.#context))) await this.write(block);
	}

	async finish(): Promise<void> {
		await this.#rows.put(undefined);
		await this.#running;
		this.#check();
		this.onEnd?.();
	}

	abort(error: unknown): void {
		this.onEnd?.(error);
		this.#context.abort.abort(error);
		this.#rows.close();
	}
}

/** The call of `input(…)` in a query. */
function findInput(select: SelectUnion): FunctionCall | undefined {
	let found: FunctionCall | undefined;
	walk(select, (node) => {
		if (node.kind !== "function" || (node as FunctionCall).name !== "input") return undefined;
		if (found) throw new DbError("INVALID_USAGE_OF_INPUT", "You can use 'input()' function only once per request.");
		found = node as FunctionCall;
		return undefined;
	});
	return found;
}

const isTrivial = ({ queries, modes }: SelectUnion): boolean =>
	modes.every((mode) => mode === "all") &&
	queries.every((query) => {
		if (query.kind !== "select") return false;
		const { from, distinct, limitWithTies, prewhere, where, groupBy, having, orderBy, limitBy } = query;
		const [first] = from ?? [];
		if (from?.length !== 1 || first?.kind !== "table" || first.table.subquery) return false;
		return !(distinct || limitWithTies || prewhere || where || groupBy || having || orderBy || limitBy);
	});

/** The query of `INSERT … SELECT` and what takes its rows. */
interface InsertedSelect {
	readonly plan: PlanStep;
	/** That of the query. */
	readonly context: QueryContext;
	/** Columns of the plan as they are written. */
	readonly header: Header;
	readonly writer: TableWriter;
}

async function openSelect(
	select: SelectUnion,
	table: Table,
	given: Header,
	context: QueryContext,
	partitionBy: Expression | undefined,
): Promise<InsertedSelect> {
	const { settings } = context;
	const inner = context.child();
	if (isTrivial(select) && settings.bool("optimize_trivial_insert_select")) {
		inner.settings.set("max_threads", String(Math.max(1, settings.number("max_insert_threads"))));
		if ((table.features.insertBlocks ?? "large") === "large") {
			const rows = settings.string("min_insert_block_size_rows");
			const bytes = settings.string("min_insert_block_size_bytes");
			if (rows !== "0") inner.settings.set("max_block_size", rows);
			if (bytes !== "0") inner.settings.set("preferred_block_size_bytes", bytes);
		}
	}
	const interpreter = await interpretQuery(select, inner);
	const plan = await interpreter.plan();
	checkArguments(plan);
	const from = interpreter.header;
	if (from.length !== given.length) throw new DbError("NUMBER_OF_COLUMNS_DOESNT_MATCH", "Number of columns doesn't match");
	const nullAsDefault = settings.bool("insert_null_as_default");
	const header = given.map(({ name, type }, i) => {
		const isNull = nullAsDefault && canBeNull(from[i]!.type) && !canBeNull(type);
		return { name, type: isNull ? withNull(type) : type };
	});
	const { streaming } = interpreter.facts;
	checkExecMode(streaming, context);
	const writer = await TableWriter.open(table, header, context, { fromQuery: true, streaming, partitionBy });
	return { plan, context: inner, header, writer };
}

/** Changes a column of a query to the type of the one in the table. */
function castTo({ name, type }: Header[number], column: Column, from: Header[number], context: QueryContext): Column {
	try {
		return castColumn(column, from.type, type, context).full();
	} catch (error) {
		if (error instanceof DbError) {
			error.addMessage(`while converting source column ${backQuoteIfNeeded(from.name)} to destination column ${backQuoteIfNeeded(name)}`);
		}
		throw error;
	}
}

async function insertFrom({ plan, context, header, writer }: InsertedSelect): Promise<void> {
	try {
		const run = await startPlan(plan, context);
		// Types that do not fit are an error without rows, too.
		for (const [i, from] of run.header.entries()) {
			castTo(header[i]!, from.constant ? new ColumnConst(from.constant, 0) : from.type.createColumn(), from, context);
		}
		run.follow({ idle: () => writer.idle() });
		keepStates(run, context, { flush: () => writer.flush() });
		for await (const chunk of run) {
			if (chunk.rows === 0) continue;
			await writer.write(chunk.with(chunk.columns.map((column, i) => castTo(header[i]!, column, run.header[i]!, context))));
		}
	} catch (error) {
		writer.abort(error);
		throw error;
	}
	await writer.finish();
}

/** The table and the columns that a statement writes. */
async function openTarget(query: InsertQuery, context: QueryContext): Promise<{ table: Table; given: Header }> {
	const table = await findTarget(query, context);
	if (query.partitionBy && !table.features.insertPartitions) {
		throw new DbError("NOT_IMPLEMENTED", "PARTITION BY clause is not supported by storage");
	}
	const given = insertedColumns(table, query.columns, context);
	if (!query.tableFunction) {
		const columns = given.map(({ name }) => name);
		context.insertTable = { id: table.id, columns };
		context.engine.access?.checkInsert(table, columns, context);
	}
	if (query.watch) throw new DbError("NOT_IMPLEMENTED", "INSERT with WATCH is not supported");
	return { table, given };
}

/** Names of the processors that write tables; those of other engines have the name of the engine in front of `Sink`. */
const sinkNames: Readonly<Record<string, string>> = {
	Null: "NullSinkToStorage",
	File: "StorageFileSink",
	URL: "StorageURLSink",
	MySQL: "StorageMySQLSink",
	MongoDB: "StorageMongoDBSink",
	Join: "SetOrJoinSink",
	Set: "SetOrJoinSink",
};

/** Lines of `EXPLAIN PIPELINE INSERT …`. Nothing is written. */
export async function explainInsert(query: InsertQuery, context: QueryContext): Promise<string[]> {
	const { table, given } = await openTarget(query, context);
	const { features, engine } = table;
	const squashes = features.insertBlocks !== "as they come";
	const sink = engine.endsWith("MergeTree") ? "MergeTreeSink" : (table.sinkName ?? sinkNames[engine] ?? `${engine}Sink`);
	const chain = [
		"CountingTransform",
		...(squashes ? ["SquashingTransform"] : []),
		"ConvertingTransform",
		query.partitionBy ? "PartitionedSink" : sink,
		"EmptySink",
	];
	const { select, partitionBy } = query;
	let graph = new PipelineGraph(undefined, context);
	if (select) {
		const { plan, context: inner, writer } = await openSelect(select, table, given, context, partitionBy);
		writer.abort(undefined);
		graph = new PipelineGraph(await completePlan(plan, inner), inner);
		const { model } = graph;
		const inParallel = engine === "Stream" || engine.endsWith("MergeTree");
		const most = inParallel ? Math.max(1, context.settings.number("max_insert_threads")) : 1;
		model.dropTotals().dropExtremes().resize(Math.min(most, model.streams));
		model.simple("ExpressionTransform").simple("MaterializingTransform");
	} else {
		(await TableWriter.open(table, given, context, { partitionBy })).abort(undefined);
	}
	for (const name of chain) graph.model.simple(name);
	graph.grow();
	return graph.lines();
}

registerStatement("insert", async (query, context) => {
	const { dataStart, format = "", select, partitionBy } = query;
	const hasRows = dataStart !== undefined || context.input !== undefined;
	const call = select && findInput(select);
	const input = call && ((await runTableFunction(call, context)) as InputTable);
	if (input && !format && (hasRows || context.session.client.interface === "http")) {
		throw new DbError("INVALID_USAGE_OF_INPUT", "FORMAT must be specified for function input()");
	}
	const { table, given } = await openTarget(query, context);
	let insert: RunningInsert;
	if (!select) insert = new TableInsert(table, await TableWriter.open(table, given, context, { partitionBy }), format, context);
	else {
		if (input) input.rows = new ChunkQueue();
		const running = insertFrom(await openSelect(select, table, given, context, partitionBy));
		if (!input) {
			await running;
			return nothing;
		}
		insert = new InputInsert(input, input.rows!, running, format, context);
	}
	if (!hasRows) return { ...nothing, insert };
	try {
		if (!format) throw new DbError("LOGICAL_ERROR", "INSERT query requires format to be set");
		await insert.read(format, withTail(dataStart === undefined ? "" : context.text.slice(dataStart), context.input));
	} catch (error) {
		insert.abort(error);
		throw error;
	}
	await insert.finish();
	return nothing;
});

async function* withTail(text: string, tail: AsyncIterable<Uint8Array> | undefined): AsyncGenerator<Uint8Array, void> {
	if (text) yield stringToBytes(text);
	if (tail) yield* tail;
}
