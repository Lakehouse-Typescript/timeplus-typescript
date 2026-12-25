/** What the codecs for values of a fixed size have in common. */
import type { DataType, FixedStringType } from "../../types/index.ts";
import { fail } from "../errors.ts";

const sizes: Partial<Record<DataType["id"], number>> = {
	bool: 1,
	uint8: 1,
	int8: 1,
	enum8: 1,
	uint16: 2,
	int16: 2,
	enum16: 2,
	date: 2,
	uint32: 4,
	int32: 4,
	float32: 4,
	decimal32: 4,
	date32: 4,
	datetime: 4,
	ipv4: 4,
	uint64: 8,
	int64: 8,
	float64: 8,
	decimal64: 8,
	datetime64: 8,
	interval: 8,
	uint128: 16,
	int128: 16,
	decimal128: 16,
	uuid: 16,
	ipv6: 16,
	uint256: 32,
	int256: 32,
	decimal256: 32,
};

/** Size of the values of a type, which has to be 1, 2, 4 or 8 for the codec. */
export function valueSize(codec: string, type: DataType, namedInError = codec): number {
	const size = type.id === "fixed_string" ? (type as FixedStringType).width : sizes[type.id];
	if (size === undefined)
		fail("BAD_ARGUMENTS", `Codec ${codec} is not applicable for ${type.name} because the data type is not of fixed size`);
	if (size === 1 || size === 2 || size === 4 || size === 8) return size;
	return fail("BAD_ARGUMENTS", `Codec ${namedInError} is only applicable for data types of size 1, 2, 4, 8 bytes. Given type ${type.name}`);
}

/** A block starts with the size of the values and the number of bytes that are not a whole value, which are stored as they are. */
export function writeValueHeader(size: number, source: Uint8Array, start: number, end: number, out: Uint8Array, at: number): number {
	const skipped = (end - start) % size || 0;
	out[at] = size;
	out[at + 1] = skipped;
	for (let i = 0; i < skipped; i++) out[at + 2 + i] = source[start + i]!;
	return skipped;
}

/** Reads what {@link writeValueHeader} wrote and gives the size of the values. */
export function readValueHeader(source: Uint8Array, start: number, end: number, out: Uint8Array, at: number, limit: number): number {
	const size = end - start < 2 ? 0 : source[start]!;
	if (size === 0) fail("CANNOT_DECOMPRESS", "Cannot decompress. File has wrong header");
	const skipped = (limit - at) % size;
	if (2 + skipped > end - start) fail("CANNOT_DECOMPRESS", "Cannot decompress. File has wrong header");
	for (let i = 0; i < skipped; i++) out[at + i] = source[start + 2 + i]!;
	return size;
}

/** A copy of bytes in memory of its own, for arrays of larger values. (`slice` of a `Buffer` of Node.js does not copy.) */
export function copyOf(source: Uint8Array, start: number, end: number): ArrayBuffer {
	const copy = new Uint8Array(end - start);
	copy.set(source.subarray(start, end));
	return copy.buffer;
}
