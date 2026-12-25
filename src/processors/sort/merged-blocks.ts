import type { Operator } from "../operator.ts";
import { UnionOperator } from "../operators/union.ts";

/** The operator below that puts several streams together, if all chunks come from it one by one. */
export function unionBelow(operator: Operator): UnionOperator | undefined {
	let input: Operator | undefined = operator;
	while (input && !(input instanceof UnionOperator)) input = input.inputs.length === 1 ? input.inputs[0] : undefined;
	return input && input.inputs.length > 1 ? input : undefined;
}

/** Where the merge is in the blocks of a stream. */
interface Position {
	readonly blocks: readonly number[];
	/** The block that the next row is in. */
	block: number;
	/** Rows of it that were taken. */
	at: number;
}

/**
 * Proton sorts each stream on its own and merges the results. A block of a stream whose rows all come next is passed on as it is, so
 * the merged rows before it make a block of their own. This finds the ends of the blocks from the streams that merged rows come from.
 */
export class MergedBlocks {
	readonly #positions: readonly Position[];
	readonly #blockSize: number;
	#open = 0;

	/** `streams` have the rows of each block of each stream. */
	constructor(streams: readonly (readonly number[])[], blockSize: number) {
		this.#positions = streams.map((blocks) => ({ blocks: blocks.filter((rows) => rows > 0), block: 0, at: 0 }));
		this.#blockSize = blockSize;
	}

	/** Rows of the last block, which more rows can follow. */
	get open(): number {
		return this.#open;
	}

	/** Takes the streams of the next rows and gives the ends of blocks among them. A block can begin with rows that came before. */
	add(streams: ArrayLike<number>): number[] {
		const blockSize = this.#blockSize;
		const ends: number[] = [];
		let start = -this.#open;
		const cut = (end: number): void => {
			if (end > start) ends.push(end);
			start = end;
		};
		for (let row = 0; row < streams.length; ) {
			const stream = streams[row]!;
			const position = this.#positions[stream]!;
			const left = position.blocks[position.block]! - position.at;
			let run = 1;
			while (run < left && streams[row + run] === stream) run++;
			if (position.at === 0 && run === left) {
				cut(row);
				cut(row + run);
			} else {
				run = Math.min(run, start + blockSize - row);
				if (row + run === start + blockSize) cut(row + run);
			}
			row += run;
			if (run < left) position.at += run;
			else {
				position.block++;
				position.at = 0;
			}
		}
		this.#open = streams.length - start;
		return ends;
	}
}

/** The ends of the blocks for all merged rows. */
export function mergedBlocks(streams: ArrayLike<number>, blocks: readonly (readonly number[])[], blockSize: number): number[] {
	const merged = new MergedBlocks(blocks, blockSize);
	const ends = merged.add(streams);
	if (merged.open > 0) ends.push(streams.length);
	return ends;
}

/** The blocks of so many rows. */
export const blocksOf = (rows: number, blockSize: number): number[] =>
	Array.from({ length: Math.ceil(rows / blockSize) }, (_, i) => Math.min(blockSize, rows - i * blockSize));
