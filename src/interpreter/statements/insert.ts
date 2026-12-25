import type { Block, Header } from "../../common/block.ts";
import { stringToBytes } from "../../common/bstr.ts";
import { DbError } from "../../common/errors.ts";
import { readBlocks } from "../../formats/read-blocks.ts";
import { whenReady } from "../../functions/not-ready.ts";
import type { Expression, InsertQuery, SelectUnion } from "../../parser/ast.ts";
import { formatNode } from "../../parser/index.ts";
import { Chunk } from "../../processors/chunk.ts";
import { PipelineGraph } from "../../processors/pipeline-graph.ts";
import type { PlanStep } from "../../processors/plan.ts";
import { formatSettingsFrom } from "../../serialization/index.ts";
import { ColumnsDescription } from "../../storage/columns.ts";
import { CellDefaults } from "../../storage/defaults.ts";
import type { Table } from "../../storage/table.ts";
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
export class RunningInsert {
	/** Columns that blocks must have. */
	readonly header: Header;
	readonly table: Table;
	/** `FORMAT` of the statement. */
	readonly format: string;
	readonly #writer: TableWriter;
	readonly #cells: CellDefaults;
	readonly #context: QueryContext;
	/** Called when all rows are written, or with the error that ends it. */
	onEnd: ((error?: unknown) => void) | undefined;

	constructor(table: Table, writer: TableWriter, format: string, context: QueryContext) {
		this.table = table;
		this.format = format;
		this.header = writer.header;
		this.#writer = writer;
		this.#context = context;
		this.#cells = new CellDefaults(writer.header, table.metadata.columns, context);
	}

	/** Adds rows with the columns of {@link header}. */
	async write(block: Block): Promise<void> {
		await this.#writer.write(
			new Chunk(
				block.columns.map(({ column }) => column),
				block.rows,
			),
		);
	}

	/** Adds the rows that are written in a format. Pieces may end anywhere. */
	async read(format: string, input: Iterable<Uint8Array> | AsyncIterable<Uint8Array>): Promise<void> {
		const settings = formatSettingsFrom(this.#context.settings);
		const fillsCells = this.#context.settings.bool("input_format_defaults_for_omitted_fields");
		for await (const { block, missing } of readBlocks(format, this.header, input, settings, inputParams(this.#context))) {
			await this.write(fillsCells ? await whenReady(() => this.#cells.fill(block, missing)) : block);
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

async function insertFrom({ plan, context, header, writer }: InsertedSelect): Promise<void> {
	try {
		const run = await startPlan(plan, context);
		run.follow({ idle: () => writer.idle() });
		keepStates(run, context, { flush: () => writer.flush() });
		for await (const chunk of run) {
			if (chunk.rows === 0) continue;
			await writer.write(
				chunk.with(chunk.columns.map((column, i) => castColumn(column.full(), run.header[i]!.type, header[i]!.type, context))),
			);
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
	if (!query.tableFunction) context.insertTable = { id: table.id, columns: given.map(({ name }) => name) };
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
	const sink = engine.endsWith("MergeTree") ? "MergeTreeSink" : (sinkNames[engine] ?? `${engine}Sink`);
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
	const { table, given } = await openTarget(query, context);
	if (query.select) {
		await insertFrom(await openSelect(query.select, table, given, context, query.partitionBy));
		return nothing;
	}
	const { dataStart, format = "" } = query;
	const insert = new RunningInsert(
		table,
		await TableWriter.open(table, given, context, { partitionBy: query.partitionBy }),
		format,
		context,
	);
	if (dataStart === undefined && !context.input) return { ...nothing, insert };
	if (!format) throw new DbError("LOGICAL_ERROR", "INSERT query requires format to be set");
	try {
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
