import type { Header } from "../../common/block.ts";
import type { QueryContext } from "../../interpreter/context.ts";
import type { AggregationParams } from "../../processors/aggregation-params.ts";
import { Aggregator } from "../../processors/aggregator.ts";
import type { Operator } from "../../processors/operator.ts";
import type { DiskFiles } from "../disk-files.ts";
import { type DataPart, loadPart } from "../mergetree/part.ts";
import { PartName } from "../mergetree/part-name.ts";
import type { PartSchema } from "../mergetree/schema.ts";
import type { SelectedPart } from "../mergetree/select.ts";
import {
	type AggregateTask,
	aggregatesOf,
	type ChainPattern,
	type Counts,
	chainFor,
	chainOfTask,
	checkCompared,
	type Piece,
	type PieceResult,
	partsOfPiece,
	saveGroups,
} from "./aggregate-task.ts";
import { OnlyHere } from "./plain-actions.ts";

/** The side of a thread: groups the rows of pieces. */

/** Parts that are kept open for the next queries. */
const KEPT_PARTS = 64;

/** Counts what operators give, as the engine does for a whole query. */
function countGiven(operator: Operator): Counts {
	const next = operator.next.bind(operator);
	const given: Counts = { rows: 0, bytes: 0, time: 0 };
	operator.next = () => {
		const start = performance.now();
		const chunk = next();
		if (chunk instanceof Promise) throw new OnlyHere("something that has to be waited for");
		given.time += performance.now() - start;
		if (chunk && chunk.rows > 0) {
			given.rows += chunk.rows;
			given.bytes += chunk.byteSize;
		}
		return chunk;
	};
	return given;
}

const parts = new Map<string, DataPart>();

function partOf(files: DiskFiles, { id, path, name }: AggregateTask["parts"][number], schema: PartSchema, onlyKeys: boolean): DataPart {
	const key = `${id} ${path}`;
	const known = parts.get(key);
	if (known) {
		parts.delete(key);
		parts.set(key, known);
		return known;
	}
	const part = loadPart(files, path, PartName.parse(name, onlyKeys), schema);
	parts.set(key, part);
	if (parts.size > KEPT_PARTS) parts.delete(parts.keys().next().value!);
	return part;
}

/** Groups the rows of a chain. Returns false if there are more groups than `most`. */
export async function groupRows(
	chain: readonly Operator[],
	aggregator: Aggregator,
	most: number,
	rest: () => void | Promise<void>,
	isApart = true,
): Promise<boolean> {
	const last = chain.at(-1)!;
	try {
		for (;;) {
			const wait = rest();
			if (wait) await wait;
			const next = last.next();
			const chunk = next instanceof Promise ? await next : next;
			if (!chunk) return true;
			const { columns, rows } = chunk;
			if (rows === 0 && !aggregator.addsEmpty(columns)) continue;
			if (isApart) checkCompared(aggregator.params, last.header, columns);
			aggregator.add(columns, rows);
			if (aggregator.size > most) return false;
		}
	} finally {
		last.close();
	}
}

/** One query of which a thread does some pieces. */
export class AggregateWork {
	readonly #task: AggregateTask;
	readonly #context: QueryContext;
	readonly #chain: ChainPattern;
	readonly #params: AggregationParams;
	readonly #parts: readonly Pick<SelectedPart, "part" | "index">[];
	readonly #header: Header;

	constructor(task: AggregateTask, schema: PartSchema, context: QueryContext, diskOf: (root: string) => DiskFiles) {
		this.#task = task;
		this.#context = context;
		this.#parts = task.parts.map((part) => ({ part: partOf(diskOf(part.root), part, schema, task.schema.onlyKeys), index: part.index }));
		const chain = chainOfTask(task, schema, context);
		const { options } = chain.source;
		const renames = new Map(this.#parts.map(({ part }, i) => [part, task.parts[i]!.renames]));
		this.#chain = {
			steps: chain.steps,
			source: { options: { ...options, plan: { ...options.plan, renames: (part) => renames.get(part) } } },
		};
		this.#header = (chain.steps.at(-1) ?? chain.source).header;
		this.#params = {
			keys: task.keys,
			aggregates: aggregatesOf(task.aggregates, context),
			overflowRow: false,
			maxRowsToGroupBy: 0,
			overflowMode: "throw",
			emptyResultForEmptySet: task.emptyResultForEmptySet,
			constantKeys: task.constantKeys,
			maxBlockSize: task.plan.maxRows,
			externalFrom: 0,
			manyGroups: 0,
			manyBytes: 0,
			onlyMerge: false,
		};
	}

	async run(piece: Piece, rest: () => void | Promise<void>): Promise<PieceResult> {
		let readRows = 0;
		let readBytes = 0;
		const chain = chainFor(this.#chain, partsOfPiece(piece, this.#parts), (rows, bytes) => {
			readRows += rows;
			readBytes += bytes;
		});
		const given = chain.map((operator) => countGiven(operator));
		const aggregator = new Aggregator(this.#header, this.#params);
		const { counters } = this.#context;
		const before = new Map(counters);
		if (!(await groupRows(chain, aggregator, this.#task.mostGroups, rest))) throw new OnlyHere("too many groups");
		const events = Array.from(counters, ([event, count]) => [event, count - (before.get(event) ?? 0)] as const).filter(
			([, count]) => count > 0,
		);
		return { ...saveGroups(aggregator, this.#header), readRows, readBytes, given, events };
	}
}
