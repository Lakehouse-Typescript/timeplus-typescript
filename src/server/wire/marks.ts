import type { BlockInfo } from "../../formats/index.ts";
import type { ChunkContext } from "../../processors/chunk.ts";

/** What servers of a query with several servers tell each other about a block besides its rows. */

export type Marks = NonNullable<BlockInfo["marks"]>;

const hasWatermark = 1n << 0n;
const hasAppendTime = 1n << 1n;
const hasSequence = 1n << 5n;

export function marksOf({ watermark, appendTime, sequence }: ChunkContext = {}): Marks {
	let flags = 0n;
	// Both stand in the same field, and the watermark is the one that counts.
	if (watermark !== undefined) flags |= hasWatermark;
	else if (appendTime !== undefined) flags |= hasAppendTime;
	if (sequence !== undefined) flags |= hasSequence;
	return [flags, watermark ?? BigInt(appendTime ?? 0), BigInt(sequence ?? 0)];
}

export function readMarks([flags, time, sequence]: Marks): ChunkContext {
	return {
		...(flags & hasWatermark && { watermark: time }),
		...((flags & (hasWatermark | hasAppendTime)) === hasAppendTime && { appendTime: Number(time) }),
		...(flags & hasSequence && { sequence: Number(sequence) }),
	};
}
