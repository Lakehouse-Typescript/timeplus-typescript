import { DbError } from "../common/errors.ts";
import { ColumnsDescription } from "../storage/columns.ts";
import { metadataOf } from "../storage/rows-table.ts";
import { Table, type TableId } from "../storage/table.ts";
import type { AlertPipeline } from "./pipeline.ts";

/** Stands for an alert among the tables of its database: no stream can have its name, and the stream that it reads cannot go away. */
export class AlertTable extends Table {
	readonly engine = "StorageAlert";
	readonly pipeline: AlertPipeline;
	readonly #remove: () => Promise<void>;

	/** `remove` takes the alert away if its database goes. */
	constructor(id: TableId, pipeline: AlertPipeline, remove: () => Promise<void>) {
		super(id, metadataOf(new ColumnsDescription([])));
		this.pipeline = pipeline;
		this.#remove = remove;
	}

	override checkAlter(): void {
		throw new DbError("NOT_IMPLEMENTED", `Alter is not supported by storage ${this.engine}`);
	}

	override shutdown(): Promise<void> {
		return this.pipeline.stop();
	}

	override drop(): Promise<void> {
		return this.#remove();
	}
}
