import type { Block, Header, NameAndType } from "../common/block.ts";
import { DbError } from "../common/errors.ts";
import type { QueryContext } from "../interpreter/context.ts";
import { Chunk } from "../processors/chunk.ts";
import type { Operator } from "../processors/operator.ts";
import type { PlanStep } from "../processors/plan.ts";
import { type PreparedSourceOptions, ReadFromPreparedSourceStep } from "../processors/steps/sources.ts";
import { ColumnsDescription } from "./columns.ts";
import { type ReadRequest, Table, type TableId, type TableMetadata } from "./table.ts";

export const metadataOf = (columns: ColumnsDescription): TableMetadata => ({ columns, comment: "", settings: [], version: 0 });

/** The step that `EXPLAIN` shows as `ReadFromStorage (Name)`. */
export function readFromStorage(
	engine: string,
	header: Header,
	source: readonly Chunk[] | ((context: QueryContext) => Operator),
	options: PreparedSourceOptions = {},
): PlanStep {
	return new ReadFromPreparedSourceStep(header, source, { name: "ReadFromStorage", description: engine, ...options });
}

/** Like {@link readFromStorage}, for a table that Proton reads with `streams` sources, and spreads the rows over all threads after that. */
export function readWithSources(
	table: Table,
	{ singleStream, context }: ReadRequest,
	header: Header,
	source: Parameters<typeof readFromStorage>[2],
	{ streams = 1, ...options }: PreparedSourceOptions = {},
): PlanStep {
	if (streams === 0) {
		return new ReadFromPreparedSourceStep(header, [], { processor: "NullSource", description: "Read from NullSource" });
	}
	const { settings } = context;
	const threads = singleStream ? 1 : settings.number("max_threads");
	return readFromStorage(table.engine, header, source, {
		streams: Math.min(streams, threads),
		resizedTo: settings.bool("parallelize_output_from_storages") ? threads : 0,
		...options,
	});
}

/** Names and types of columns that a query asks for. */
export function pickColumns(table: Table, names: readonly string[]): NameAndType[] {
	return names.map((name) => {
		const column = table.metadata.columns.get(name) ?? table.virtuals.find((virtual) => virtual.name === name);
		if (!column) throw new DbError("NOT_FOUND_COLUMN_IN_BLOCK", `Not found column ${name} in block`);
		return { name, type: column.type };
	});
}

/** A table whose rows are all there, for `values` and the like. */
export class RowsTable extends Table {
	readonly engine: string;
	readonly #rows: Block;

	constructor(id: TableId, columns: ColumnsDescription, rows: Block, engine = "Values") {
		super(id, metadataOf(columns));
		this.engine = engine;
		this.#rows = rows;
	}

	static of(id: TableId, rows: Block, engine?: string): RowsTable {
		return new RowsTable(id, ColumnsDescription.of(rows.header), rows, engine);
	}

	override read({ columns }: ReadRequest): PlanStep {
		const { rows } = this.#rows;
		const picked = columns.map((name) => this.#rows.find(name)!.column);
		return readFromStorage(this.engine, pickColumns(this, columns), rows > 0 ? [new Chunk(picked, rows)] : []);
	}
}
