import type { Header } from "../../../common/block.ts";
import { DbError } from "../../../common/errors.ts";
import type { QueryContext } from "../../../interpreter/context.ts";
import { interpretQuery } from "../../../interpreter/query.ts";
import { completePlan } from "../../../interpreter/run-query.ts";
import type { SelectUnion } from "../../../parser/ast.ts";
import { cloneNode } from "../../../parser/index.ts";
import { type Chunk, emptyChunk } from "../../../processors/chunk.ts";
import { Operator } from "../../../processors/operator.ts";
import { modelOf, type PipelineModel } from "../../../processors/pipeline-model.ts";
import { buildPlan, type PlanOutput, PlanStep } from "../../../processors/plan.ts";
import type { TableCode, TableProgram } from "../../../udf/python/table-program.ts";
import type { ColumnsDescription } from "../../columns.ts";
import { metadataOf, pickColumns } from "../../rows-table.ts";
import { type ReadRequest, Table, type TableFeatures, type TableId } from "../../table.ts";
import { openProgram } from "./stream.ts";

/** `python_table(stream, source, column, …)`: the function of a stream gets rows of something else, and makes its own out of them. */

interface PipeOptions {
	readonly code: TableCode;
	/** The columns that the function makes. */
	readonly columns: ColumnsDescription;
	readonly source: Table | SelectUnion;
	/** Columns of the source that the function gets. */
	readonly inputs: readonly string[];
}

/** Gives each block of rows to the function. */
class PythonTableTransform extends Operator {
	readonly name = "PythonTableTransform";
	readonly #input: Operator;
	readonly #program: TableProgram;
	readonly #args: Header;
	readonly #places: readonly number[];
	#isDone = false;

	constructor(input: Operator, program: TableProgram, args: readonly string[]) {
		super(program.header, [input]);
		this.#input = input;
		this.#program = program;
		this.#places = args.map((name) => input.header.findIndex((column) => column.name === name));
		const missing = this.#places.indexOf(-1);
		if (missing >= 0) throw new DbError("BAD_ARGUMENTS", `Column '${args[missing]}' not found in source for Python external stream`);
		this.#args = this.#places.map((place) => input.header[place]!);
	}

	async next(): Promise<Chunk | undefined> {
		if (this.#isDone) return undefined;
		const chunk = await this.#input.next();
		if (!chunk) {
			this.#isDone = true;
			await this.#program.end();
			return undefined;
		}
		if (chunk.rows === 0) return chunk.with(emptyChunk(this.header).columns, 0);
		const { columns, rows } = await this.#program.turn(
			this.#args,
			this.#places.map((place) => chunk.columns[place]!),
		);
		return chunk.with(columns, rows);
	}

	override totals(): undefined {
		return undefined;
	}

	override extremes(): undefined {
		return undefined;
	}

	override close(): void {
		this.#program.close();
		super.close();
	}
}

/** `EXPLAIN` does not show what the rows come from. */
class ReadThroughFunction extends PlanStep {
	readonly name = "ReadFromStorage";
	readonly #output: PlanOutput;
	readonly #options: PipeOptions;
	#source: PlanStep;

	constructor(source: PlanStep, engine: string, header: Header, options: PipeOptions) {
		super();
		this.description = engine;
		this.#source = source;
		this.#options = options;
		this.#output = { header, streaming: source.streaming };
	}

	protected override computeOutput(): PlanOutput {
		return this.#output;
	}

	override async prepare(context: QueryContext): Promise<void> {
		this.#source = await completePlan(this.#source, context);
	}

	build(_inputs: readonly Operator[], context: QueryContext): Operator {
		const { code, columns, inputs } = this.#options;
		const input = buildPlan(this.#source, context);
		const use = { columns: [...columns], wanted: this.header.map(({ name }) => name), isEndless: this.streaming };
		return new PythonTableTransform(input, openProgram(code, use, context), inputs);
	}

	override modelPipeline(_inputs: readonly PipelineModel[], context: QueryContext): PipelineModel {
		return modelOf(this.#source, context).simple("PythonTableTransform", this.header);
	}
}

export class PythonPipe extends Table {
	readonly engine = "PythonTableWithInput";
	readonly #options: PipeOptions;

	constructor(id: TableId, options: PipeOptions) {
		super(id, metadataOf(options.columns));
		this.#options = options;
	}

	override get features(): TableFeatures {
		return { streaming: true, subcolumns: true };
	}

	override async read(request: ReadRequest): Promise<PlanStep> {
		return new ReadThroughFunction(await this.#readSource(request), this.engine, pickColumns(this, request.columns), this.#options);
	}

	async #readSource({ context, streaming, maxBlockSize }: ReadRequest): Promise<PlanStep> {
		const { source, inputs } = this.#options;
		if (!(source instanceof Table)) {
			const interpreter = await interpretQuery(cloneNode(source), context, { depth: 1, isSubquery: true }, [...inputs]);
			interpreter.ignoreTotals();
			return interpreter.plan();
		}
		const again = inputs.find((name, i) => inputs.indexOf(name) < i);
		if (again !== undefined) throw new DbError("COLUMN_QUERIED_MORE_THAN_ONCE", `Column ${again} queried more than once`);
		const facts = await source.facts(context);
		return source.read({
			columns: inputs,
			context,
			streaming: facts.streaming ? (streaming ?? { seekTo: [], backfill: false, inOrder: false }) : undefined,
			final: false,
			limit: 0,
			limitAfterFilter: 0,
			maxBlockSize,
			stage: "fetch_columns",
			singleStream: true,
		});
	}
}
