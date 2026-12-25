import { ColumnVector } from "../../columns/index.ts";
import type { NameAndType } from "../../common/block.ts";
import { ActionsDag } from "../../interpreter/actions.ts";
import type { QueryContext } from "../../interpreter/context.ts";
import { Chunk } from "../../processors/chunk.ts";
import { checkSize, sizeLimits } from "../../processors/limits.ts";
import { type Next, Operator } from "../../processors/operator.ts";
import { PipelineModel } from "../../processors/pipeline-model.ts";
import { FilterableSource, type PlanOutput } from "../../processors/plan.ts";
import { types } from "../../types/index.ts";
import { ColumnsDescription } from "../columns.ts";
import { filterOf } from "../filter-of.ts";
import { IndexSets } from "../mergetree/filter-tree.ts";
import { KeyCondition } from "../mergetree/key-condition.ts";
import { metadataOf } from "../rows-table.ts";
import { type ReadRequest, streamsOf, Table, type TableId } from "../table.ts";
import { intersect, type NumberRange, plainRanges } from "./number-ranges.ts";

const header: readonly NameAndType[] = [{ name: "number", type: types.uint64 }];
const LAST = (1n << 64n) - 1n;

/** `system.numbers`, `numbers(…)` and `numbers_mt(…)`. */
export class NumbersTable extends Table {
	readonly engine = "SystemNumbers";
	readonly offset: bigint;
	/** All numbers without it. */
	readonly limit: bigint | undefined;
	/** Proton reads it with many threads. */
	readonly manyThreads: boolean;

	constructor(id: TableId, options: { offset?: bigint; limit?: bigint | undefined; manyThreads?: boolean } = {}) {
		super(id, metadataOf(ColumnsDescription.of(header)));
		this.offset = options.offset ?? 0n;
		this.limit = options.limit;
		this.manyThreads = options.manyThreads ?? false;
	}

	override get features() {
		return { system: true, evenReading: true };
	}

	override read(request: ReadRequest): ReadNumbersStep {
		return new ReadNumbersStep(this, request);
	}

	/** Past the greatest number it goes on with 0. */
	get ranges(): NumberRange[] {
		const { offset, limit } = this;
		if (limit === undefined) return [{ first: offset, last: LAST }];
		if (limit === 0n) return [];
		const last = offset + limit - 1n;
		if (last <= LAST) return [{ first: offset, last }];
		return [
			{ first: offset, last: LAST },
			{ first: 0n, last: last - LAST - 1n },
		];
	}
}

class ReadNumbersStep extends FilterableSource {
	readonly name = "ReadFromSystemNumbers";
	readonly #table: NumbersTable;
	readonly #request: ReadRequest;
	/** Absent if ranges cannot answer the condition of the query, so that all numbers are read. */
	#ranges: NumberRange[] | undefined;
	#streams = 1;

	constructor(table: NumbersTable, request: ReadRequest) {
		super();
		this.#table = table;
		this.#request = request;
	}

	protected override computeOutput(): PlanOutput {
		return { header, streaming: false, singleStream: this.#table.manyThreads ? undefined : true };
	}

	override async prepare(context: QueryContext): Promise<void> {
		const { ranges: all, manyThreads } = this.#table;
		const { maxBlockSize, query, limitAfterFilter } = this.#request;
		const threads = manyThreads ? streamsOf(this.#request) : 1;
		this.#streams = threads;
		let ranges = all;
		const isFiltered = this.filters.length > 0;
		if (isFiltered) {
			const key = new ActionsDag(context, header);
			const sets = new IndexSets(context, false);
			const condition = await KeyCondition.make(filterOf(this.filters, context), ["number"], key, sets, context);
			const wanted = plainRanges(condition.condition);
			if (!wanted) return;
			ranges = all.flatMap((range) => intersect(wanted, [range]));
		}
		if (limitAfterFilter > 0 && (isFiltered || (!query?.where && !query?.prewhere))) ranges = firstOf(ranges, BigInt(limitAfterFilter));
		const total = countOf(ranges);
		checkRows(total, context);
		this.#ranges = ranges;
		this.#streams = Math.max(1, Math.min(threads, Number(total / BigInt(maxBlockSize))));
	}

	build(_inputs: readonly Operator[], { progress }: QueryContext): Operator {
		const { maxBlockSize, onlyCount, limitAfterFilter } = this.#request;
		const all = this.#ranges ? countOf(this.#ranges) : (this.#table.limit ?? 0n);
		const total = Number(BigInt.asUintN(64, all));
		progress.totalRowsToRead += !this.#ranges && limitAfterFilter > 0 ? Math.min(total, limitAfterFilter) : total;
		return new NumbersSource(this.#ranges ?? this.#table.ranges, maxBlockSize, this.#ranges !== undefined, onlyCount);
	}

	override modelPipeline(): PipelineModel {
		if (this.#ranges?.length === 0) return new PipelineModel(header).source("NullSource", 1);
		const model = new PipelineModel(header).source(this.#ranges ? "NumbersRange" : "Numbers", this.#streams);
		return this.#ranges || this.#table.limit === undefined ? model : model.simple("Limit");
	}
}

const countOf = (ranges: readonly NumberRange[]): bigint => ranges.reduce((sum, { first, last }) => sum + last - first + 1n, 0n);

/** The first `rows` numbers of the ranges. */
function firstOf(ranges: readonly NumberRange[], rows: bigint): NumberRange[] {
	const result: NumberRange[] = [];
	let rest = rows;
	for (const { first, last } of ranges) {
		if (rest === 0n) break;
		const size = last - first + 1n;
		if (size >= rest) {
			result.push({ first, last: first + rest - 1n });
			break;
		}
		result.push({ first, last });
		rest -= size;
	}
	return result;
}

function checkRows(rows: bigint, { settings }: QueryContext): void {
	for (const suffix of ["", "_leaf"]) {
		const limits = sizeLimits(settings, `max_rows_to_read${suffix}`, "max_bytes_to_read", `read_overflow_mode${suffix}`);
		if (limits.overflow === "break") continue;
		// All numbers there are count as none, since Proton takes 64 bits of their count.
		checkSize(
			{ ...limits, maxBytes: 0 },
			Number(BigInt.asUintN(64, rows)),
			0,
			`rows (controlled by 'max_rows_to_read${suffix}' setting)`,
			"TOO_MANY_ROWS",
		);
	}
}

/** Counts through ranges. Does without big integers for each row by writing the two halves of the numbers. */
class NumbersSource extends Operator {
	readonly name: string;
	readonly #ranges: readonly NumberRange[];
	readonly #blockSize: number;
	/** Nobody looks at the numbers, so that one column does for all chunks. */
	readonly #onlyCount: boolean;
	#counted: ColumnVector | undefined;
	#range = 0;
	#next: bigint;

	constructor(ranges: readonly NumberRange[], blockSize: number, isRange: boolean, onlyCount = false) {
		super(header);
		this.name = isRange ? "NumbersRange" : "Numbers";
		this.#ranges = ranges;
		this.#blockSize = blockSize;
		this.#onlyCount = onlyCount;
		this.#next = ranges[0]?.first ?? 0n;
	}

	next(): Next {
		let rows = 0;
		const parts: { start: bigint; size: number }[] = [];
		while (rows < this.#blockSize && this.#range < this.#ranges.length) {
			const { last } = this.#ranges[this.#range]!;
			const left = last - this.#next + 1n;
			const wanted = this.#blockSize - rows;
			const size = left > BigInt(wanted) ? wanted : Number(left);
			parts.push({ start: this.#next, size });
			rows += size;
			this.#next += BigInt(size);
			if (this.#next > last) this.#next = this.#ranges[++this.#range]?.first ?? 0n;
		}
		if (rows === 0) return undefined;
		if (this.#onlyCount) {
			this.#counted ??= new ColumnVector("u64", new BigUint64Array(this.#blockSize));
			return new Chunk([rows === this.#blockSize ? this.#counted : this.#counted.slice(0, rows)], rows);
		}
		const data = new BigUint64Array(rows);
		const halves = new Uint32Array(data.buffer);
		let row = 0;
		for (const { start, size } of parts) {
			let low = Number(start & 0xffffffffn);
			let high = Number(start >> 32n);
			for (const end = row + size; row < end; row++) {
				halves[2 * row] = low;
				halves[2 * row + 1] = high;
				if (++low === 4294967296) {
					low = 0;
					high++;
				}
			}
		}
		return new Chunk([new ColumnVector("u64", data)], rows);
	}

	override totals(): undefined {
		return undefined;
	}

	override extremes(): undefined {
		return undefined;
	}
}
