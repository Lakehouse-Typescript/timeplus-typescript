import type { Header } from "../../common/block.ts";
import type { Operator } from "../../processors/operator.ts";
import { ChunksSource } from "../../processors/operators/sources.ts";
import { PipelineModel } from "../../processors/pipeline-model.ts";
import { FilterableSource, type PlanOutput } from "../../processors/plan.ts";
import { filteredHeader } from "../../processors/steps/expression.ts";
import type { ReadRequest } from "../table.ts";
import { type PartSource, ReadFromMergeTree } from "./read-step.ts";

/** Stands for the read of a table that has no parts at all. */
export class ReadNoPartsStep extends FilterableSource {
	readonly name = "ReadFromPreparedSource";
	override readonly sortingKey: FilterableSource["sortingKey"];
	/** What comes out of the source and then out of each condition of `PREWHERE`. */
	readonly #headers: readonly Header[];

	constructor(source: PartSource, request: ReadRequest) {
		super();
		this.description = "Read from NullSource";
		const { prewhere, query } = request;
		const read = new ReadFromMergeTree(source, { ...request, prewhere: undefined });
		// The order of the key is good for `ORDER BY`, but not for windows, groups and the like.
		this.sortingKey = query?.orderBy && !query.groupBy ? read.sortingKey : undefined;
		const headers: Header[] = [read.header];
		if (prewhere?.rowFilter) {
			const { actions, column } = prewhere.rowFilter;
			headers.push(filteredHeader(actions.resultHeader(headers.at(-1)!), column, true));
		}
		if (prewhere) headers.push(filteredHeader(prewhere.actions.resultHeader(headers.at(-1)!), prewhere.column, prewhere.removeColumn));
		this.#headers = headers;
	}

	protected override computeOutput(): PlanOutput {
		const header = this.#headers.at(-1)!;
		return { header, streaming: false, sorted: this.inputOrder && this.keyOrder(header) };
	}

	build(): Operator {
		return new ChunksSource("NullSource", this.header, []);
	}

	override modelPipeline(): PipelineModel {
		const [first, ...rest] = this.#headers;
		let model = new PipelineModel(first!).source("NullSource", 1);
		for (const header of rest) model = model.simple("FilterTransform", header);
		return model;
	}
}
