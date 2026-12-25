import { LibcxxMap } from "../aggregates/hash-map-order.ts";
import type { ByteWriter } from "../common/bytes.ts";

/**
 * Writes how many values the parts of a json or dynamic column have: those with a column of their own, and by name some of the others.
 * Proton has these in a hash map, and writes them in its order.
 */
export function writeStatistics(output: ByteWriter, counts: readonly number[], shared: Iterable<readonly [string, number]>): void {
	for (const count of counts) output.varUInt(count);
	const ordered = new LibcxxMap<number>();
	for (const [name, count] of shared) ordered.add(name, count);
	output.varUInt(ordered.size);
	for (const [name, count] of ordered.entries()) {
		output.string(name as string);
		output.varUInt(count);
	}
}
