import type { NameAndType } from "../../common/block.ts";
import { ActionsDag } from "../../interpreter/actions.ts";
import type { PlanStep } from "../../processors/plan.ts";
import { ExpressionStep } from "../../processors/steps/index.ts";
import { type ReadRequest, Table, type TableFeatures, type TableId, type TableMetadata } from "../table.ts";
import type { DataPart } from "./part.ts";
import { type PartSource, ReadFromMergeTree } from "./read-step.ts";
import type { PartSchema } from "./schema.ts";
import { virtualColumns } from "./virtuals.ts";

/** What tables that stand for some rows of another one have in common with it. */
abstract class InnerTable extends Table {
	readonly engine = "MergeTree";
	readonly #schema: PartSchema;

	constructor(id: TableId, metadata: TableMetadata, schema: PartSchema) {
		super(id, metadata);
		this.#schema = schema;
	}

	override get features(): TableFeatures {
		return { subcolumns: true, indexForIn: true, prewhere: true };
	}

	override get virtuals(): readonly NameAndType[] {
		return virtualColumns(this.#schema);
	}
}

/** One part as a table of its own. */
export class PartTable extends InnerTable {
	readonly #source: Omit<PartSource, "parts">;
	readonly #part: DataPart;

	constructor(id: TableId, source: Omit<PartSource, "parts">, part: DataPart) {
		super(id, source.schema.metadata, source.schema);
		this.#source = source;
		this.#part = part;
	}

	/** Gives one granule at a time. */
	override read(request: ReadRequest): PlanStep {
		return new ReadFromMergeTree({ ...this.#source, parts: [this.#part] }, { ...request, maxBlockSize: 1, singleStream: true });
	}
}

/** Rows that a query has made out of those of a table. They have columns of the same names. */
export class DerivedTable extends InnerTable {
	readonly #rows: PlanStep | undefined;

	/** Without `rows` the table can be named in queries but not read. */
	constructor(id: TableId, schema: PartSchema, rows?: PlanStep) {
		super(id, schema.metadata, schema);
		this.#rows = rows;
	}

	override get features(): TableFeatures {
		return { subcolumns: true };
	}

	override read({ columns, context }: ReadRequest): PlanStep {
		const rows = this.#rows!;
		const actions = new ActionsDag(context, rows.header);
		actions.keepOutputs(columns);
		actions.projectsInput = true;
		return new ExpressionStep(rows, actions);
	}
}
