import { DbError } from "../../common/errors.ts";
import { stringArgument } from "../../interpreter/evaluate.ts";
import type { Chunk } from "../../processors/chunk.ts";
import { type Next, Operator } from "../../processors/operator.ts";
import type { PlanStep } from "../../processors/plan.ts";
import type { ColumnsDescription } from "../columns.ts";
import { columnsFromText } from "../make-columns.ts";
import { metadataOf, pickColumns, readFromStorage } from "../rows-table.ts";
import { type ReadRequest, Table, type TableId } from "../table.ts";
import { registerTableFunctions } from "./registry.ts";
import { functionId } from "./simple.ts";

/** Hands rows over from whoever sends them to the query that reads them, one chunk at a time. */
export class ChunkQueue {
	#waiting: { readonly chunk: Chunk | undefined; taken(): void } | undefined;
	#wanted: ((chunk: Chunk | undefined) => void) | undefined;
	#isClosed = false;

	/** Done when the reader has taken the rows, or does not want any more. `undefined` says that there are no more. */
	put(chunk: Chunk | undefined): Promise<void> | void {
		if (this.#isClosed) return;
		const wanted = this.#wanted;
		if (wanted) {
			this.#wanted = undefined;
			wanted(chunk);
			return;
		}
		return new Promise((taken) => {
			this.#waiting = { chunk, taken };
		});
	}

	take(): Next {
		const waiting = this.#waiting;
		if (this.#isClosed) return undefined;
		if (!waiting) {
			return new Promise((resolve) => {
				this.#wanted = resolve;
			});
		}
		this.#waiting = undefined;
		waiting.taken();
		return waiting.chunk;
	}

	/** Nobody reads any more. */
	close(): void {
		this.#isClosed = true;
		this.#waiting?.taken();
		this.#wanted?.(undefined);
	}
}

class InputSource extends Operator {
	readonly name = "Input";
	readonly #rows: ChunkQueue;
	readonly #places: readonly number[];

	constructor(table: InputTable, names: readonly string[], rows: ChunkQueue) {
		super(pickColumns(table, names));
		this.#rows = rows;
		const all = table.metadata.columns.physical.map(({ name }) => name);
		this.#places = names.map((name) => all.indexOf(name));
	}

	next(): Next {
		const pick = (chunk: Chunk | undefined): Chunk | undefined => chunk?.with(this.#places.map((place) => chunk.columns[place]!));
		const chunk = this.#rows.take();
		return chunk instanceof Promise ? chunk.then(pick) : pick(chunk);
	}

	override totals(): undefined {
		return undefined;
	}

	override extremes(): undefined {
		return undefined;
	}
}

/** The rows that are sent with an `INSERT … SELECT`. */
export class InputTable extends Table {
	readonly engine = "Input";
	/** Where the rows come from. Whatever runs the `INSERT` sets it. */
	rows: ChunkQueue | undefined;

	constructor(id: TableId, columns: ColumnsDescription) {
		super(id, metadataOf(columns));
	}

	override read({ columns }: ReadRequest): PlanStep {
		const { rows } = this;
		if (!rows) {
			const message = "Input stream is not initialized, input() must be used only in INSERT SELECT query";
			throw new DbError("INVALID_USAGE_OF_INPUT", message);
		}
		return readFromStorage(this.engine, pickColumns(this, columns), () => new InputSource(this, columns, rows), { processor: this.engine });
	}
}

registerTableFunctions({
	name: "input",
	async execute(call, context) {
		if (call.args.length !== 1) {
			throw new DbError("NUMBER_OF_ARGUMENTS_DOESNT_MATCH", "Function 'input' requires exactly 1 argument: structure");
		}
		return new InputTable(functionId(call), await columnsFromText(await stringArgument(call.args[0]!, "structure", context), context));
	},
});
