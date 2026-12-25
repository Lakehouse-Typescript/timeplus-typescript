import type { Operator } from "../operator.ts";
import { UnionOperator } from "../operators/union.ts";

/** The operator below that puts several streams together, if all chunks come from it one by one. */
export function unionBelow(operator: Operator): UnionOperator | undefined {
	let input: Operator | undefined = operator;
	while (input && !(input instanceof UnionOperator)) input = input.inputs.length === 1 ? input.inputs[0] : undefined;
	return input && input.inputs.length > 1 ? input : undefined;
}

/**
 * Proton sorts each stream on its own and merges the results. A chunk of a stream whose rows all come next is passed on as it is, so
 * the merged rows before it make a block of their own. Gives the ends of the blocks for merged rows, whose streams are given.
 */
export function mergedBlocks(streams: ArrayLike<number>, sizes: ReadonlyMap<number, number>, blockSize: number): number[] {
	const ends: number[] = [];
	const done = new Map<number, number>();
	let start = 0;
	const cut = (end: number): void => {
		if (end > start) ends.push(end);
		start = end;
	};
	for (let row = 0; row < streams.length; ) {
		const stream = streams[row]!;
		const before = done.get(stream) ?? 0;
		const at = before % blockSize;
		const left = Math.min(blockSize - at, sizes.get(stream)! - before);
		let run = 1;
		while (run < left && streams[row + run] === stream) run++;
		if (at === 0 && run === left) {
			cut(row);
			cut(row + run);
		} else {
			run = Math.min(run, start + blockSize - row);
			if (row + run === start + blockSize) cut(row + run);
		}
		row += run;
		done.set(stream, before + run);
	}
	cut(streams.length);
	return ends;
}
