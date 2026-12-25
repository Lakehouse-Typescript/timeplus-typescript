import { type Column, ColumnVector } from "../../columns/index.ts";
import type { Header } from "../../common/block.ts";
import type { Chunk } from "../chunk.ts";
import type { WindowDescription } from "../descriptions.ts";
import { plainColumn } from "../plain-column.ts";
import { markChanges } from "./changes.ts";
import { type Count, WindowFunction } from "./functions.ts";

/** Where the count of rows stands. */
type Counts = Record<Count, number>;

/** Computes window functions that only count rows, such as `row_number`. They need no frames, so each block is done as soon as it comes. */
export class RowCounting {
	readonly #counts: readonly Count[];
	readonly #isRows: boolean;
	readonly #partitionBy: readonly number[];
	readonly #orderBy: readonly number[];
	#last: { readonly columns: readonly Column[]; readonly counts: Counts } | undefined;

	/** Nothing if there are other functions, or offsets that have to be checked. */
	static for(header: Header, { partitionBy, orderBy, frame, functions }: WindowDescription): RowCounting | undefined {
		if (frame.beginOffset || frame.endOffset) return undefined;
		const counts = functions.flatMap((call) => (call.function instanceof WindowFunction && call.function.counts) || []);
		const position = ({ name }: { readonly name: string }): number => header.findIndex((column) => column.name === name);
		const places = [partitionBy.map(position), orderBy.map(position)] as const;
		if (counts.length < functions.length || places.flat().includes(-1)) return undefined;
		return new RowCounting(counts, frame.type === "rows", ...places);
	}

	private constructor(counts: readonly Count[], isRows: boolean, partitionBy: readonly number[], orderBy: readonly number[]) {
		this.#counts = counts;
		this.#isRows = isRows;
		this.#partitionBy = partitionBy;
		this.#orderBy = orderBy;
	}

	/** Adds the counts to a block that is not empty. */
	count(chunk: Chunk): Chunk {
		const columns = chunk.columns.map(plainColumn);
		const { rows } = chunk;
		const last = this.#last;
		const mark = (positions: readonly number[]): Uint8Array | undefined => {
			const pick = (from: readonly Column[]) => positions.map((position) => from[position]!);
			return positions.length === 0 ? undefined : markChanges(pick(columns), rows, last && pick(last.columns));
		};
		const partitions = mark(this.#partitionBy) ?? new Uint8Array(rows);
		const peers = this.#isRows ? new Uint8Array(rows).fill(1) : (mark(this.#orderBy) ?? new Uint8Array(rows));
		let counts: Counts = { rowNumber: 0, rank: 0, denseRank: 0 };
		const results = this.#counts.map((which) => {
			// low and high half of each number
			const words = new Uint32Array(2 * rows);
			let { rowNumber, rank, denseRank } = last?.counts ?? counts;
			if (!last) partitions[0] = 1;
			for (let row = 0; row < rows; row++) {
				rowNumber++;
				if (partitions[row] !== 0) rowNumber = rank = denseRank = 1;
				else if (peers[row] !== 0) {
					rank = rowNumber;
					denseRank++;
				}
				words[2 * row] = which === "rowNumber" ? rowNumber : which === "rank" ? rank : denseRank;
			}
			counts = { rowNumber, rank, denseRank };
			return new ColumnVector("u64", new BigUint64Array(words.buffer));
		});
		this.#last = { columns, counts };
		return chunk.with([...chunk.columns, ...results]);
	}
}
