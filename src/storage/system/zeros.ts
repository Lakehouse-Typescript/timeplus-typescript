import { ColumnVector } from "../../columns/index.ts";
import type { NameAndType } from "../../common/block.ts";
import { Chunk } from "../../processors/chunk.ts";
import { ChunksSource } from "../../processors/operators/sources.ts";
import type { PlanStep } from "../../processors/plan.ts";
import { types } from "../../types/index.ts";
import { ColumnsDescription } from "../columns.ts";
import { metadataOf, readFromStorage } from "../rows-table.ts";
import { type ReadRequest, Table, type TableId } from "../table.ts";

const header: readonly NameAndType[] = [{ name: "zero", type: types.uint8 }];

function* zeros(limit: number | undefined, blockSize: number): Generator<Chunk> {
	const chunkOf = (rows: number): Chunk => new Chunk([new ColumnVector("u8", new Uint8Array(rows))], rows);
	const full = chunkOf(Math.min(blockSize, limit ?? blockSize));
	for (let rest = limit ?? Number.POSITIVE_INFINITY; rest > 0; rest -= full.rows) yield rest < full.rows ? chunkOf(rest) : full;
}

/** `system.zeros`, `zeros(…)` and `zeros_mt(…)`. */
export class ZerosTable extends Table {
	readonly engine = "SystemZeros";
	readonly #limit: number | undefined;
	readonly #manyThreads: boolean;

	constructor(id: TableId, limit: number | undefined, manyThreads: boolean) {
		super(id, metadataOf(ColumnsDescription.of(header)));
		this.#limit = limit;
		this.#manyThreads = manyThreads;
	}

	override get features() {
		return { system: true };
	}

	override read({ maxBlockSize, context, singleStream }: ReadRequest): PlanStep {
		const limit = this.#limit;
		const inOne = !this.#manyThreads || singleStream || (limit !== undefined && limit < maxBlockSize);
		return readFromStorage(this.engine, header, () => new ChunksSource("Zeros", header, zeros(limit, maxBlockSize)), {
			processor: "Zeros",
			streams: inOne ? 1 : Math.max(1, context.settings.number("max_threads")),
		});
	}
}
