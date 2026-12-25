import type { ColumnString } from "../../columns/index.ts";
import type { ByteReader, ByteWriter } from "../../common/bytes.ts";

function isLess(a: Uint8Array, aStart: number, aEnd: number, b: Uint8Array, bStart: number, bEnd: number): boolean {
	const [aSize, bSize] = [aEnd - aStart, bEnd - bStart];
	for (let i = 0; i < aSize && i < bSize; i++) if (a[aStart + i] !== b[bStart + i]) return a[aStart + i]! < b[bStart + i]!;
	return aSize < bSize;
}

function isBefore(a: Uint8Array, b: Uint8Array): boolean {
	return isLess(a, 0, a.length, b, 0, b.length);
}

/** The first and the last key of a file in the order of their bytes. */
export class KeyRange {
	readonly first: Uint8Array;
	readonly last: Uint8Array;

	constructor(first: Uint8Array, last: Uint8Array) {
		this.first = first;
		this.last = last;
	}

	/** The range of some of the keys. Nothing if there are none. */
	static of({ chars, offsets }: ColumnString, rows: readonly number[]): KeyRange | undefined {
		if (rows.length === 0) return undefined;
		let [first, last] = [rows[0]!, rows[0]!];
		for (const row of rows) {
			const [start, end] = [offsets[row]!, offsets[row + 1]!];
			if (isLess(chars, start, end, chars, offsets[first]!, offsets[first + 1]!)) first = row;
			else if (isLess(chars, offsets[last]!, offsets[last + 1]!, chars, start, end)) last = row;
		}
		return new KeyRange(chars.slice(offsets[first]!, offsets[first + 1]!), chars.slice(offsets[last]!, offsets[last + 1]!));
	}

	overlaps(other: KeyRange): boolean {
		return !isBefore(this.last, other.first) && !isBefore(other.last, this.first);
	}

	/** The range of the keys of both. */
	with(other: KeyRange | undefined): KeyRange {
		if (!other) return this;
		return new KeyRange(
			isBefore(other.first, this.first) ? other.first : this.first,
			isBefore(this.last, other.last) ? other.last : this.last,
		);
	}
}

export function saveRanges(output: ByteWriter, ranges: readonly KeyRange[]): void {
	output.varUInt(ranges.length);
	for (const { first, last } of ranges) {
		for (const key of [first, last]) {
			output.varUInt(key.length);
			output.append(key);
		}
	}
}

export function loadRanges(input: ByteReader): KeyRange[] {
	const key = (): Uint8Array => input.take(input.varUInt()).slice();
	return Array.from({ length: input.varUInt() }, () => new KeyRange(key(), key()));
}
