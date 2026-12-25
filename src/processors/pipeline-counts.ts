import { encodeUtf8 } from "../common/bstr.ts";
import type { QueryContext } from "../interpreter/context.ts";
import type { Operator } from "./operator.ts";
import { StreamingSource } from "./streaming-source.ts";

/** A running query as a graph: which operators there are, how much each has worked on and where its rows go. */
export interface PipelineCounts {
	readonly edges: readonly { readonly from: number; readonly to: number }[];
	readonly nodes: readonly {
		readonly id: number;
		readonly metric: Readonly<Record<string, number>>;
		readonly name: string;
		readonly status: "Ready" | "NeedData" | "Finished";
	}[];
	readonly thread_ids: readonly number[];
}

/** Under this name the storage of a context has the function that counts what the whole query has done. */
const countsKey = "pipeline counts";

/** Says who can tell what a query has done so far. */
export function setPipelineCounts(context: QueryContext, count: () => PipelineCounts): void {
	context.storage.set(countsKey, count);
}

/** What the operators of a query have done so far; undefined if it has none, as before its start. */
export function pipelineCounts(context: QueryContext): PipelineCounts | undefined {
	return (context.storage.get(countsKey) as (() => PipelineCounts) | undefined)?.();
}

export function countPipeline(operators: readonly Operator[], isOpen: boolean): PipelineCounts {
	const ids = new Map(operators.map((operator, id) => [operator, id]));
	const nodes = operators.map((operator, id) => {
		const { given, inputs, name } = operator;
		const isSource = operator instanceof StreamingSource;
		// Rows are counted where they come in, or for sources where they come out.
		const worked = inputs.length > 0 ? inputs.map((input) => input.given) : [given];
		const sum = (which: "rows" | "bytes"): number => worked.reduce((total, counts) => total + counts[which], 0);
		const waited = inputs.reduce((total, input) => total + input.given.time, 0);
		const metric: Record<string, number> = {};
		if (isSource) {
			const { start, end } = operator.facts.processed;
			// Before the first record it is the one before those that will be read.
			const before = operator.position - 1;
			Object.assign(metric, { last_processed_sn_end: end < 0 ? before : end, last_processed_sn_start: start < 0 ? before : start });
		}
		metric.processed_bytes = sum("bytes");
		metric.processed_rows = sum("rows");
		metric.processed_time_ns = Math.max(0, Math.round((given.time - waited) * 1e6));
		return { id, metric, name, status: !isOpen ? ("Finished" as const) : isSource ? ("Ready" as const) : ("NeedData" as const) };
	});
	const edges = operators.flatMap((operator, to) => operator.inputs.map((input) => ({ from: ids.get(input)!, to })));
	return { edges, nodes, thread_ids: [] };
}

export const pipelineText = (counts: PipelineCounts): string => encodeUtf8(JSON.stringify(counts));
