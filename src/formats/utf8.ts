import { doubleWidthRanges, zeroWidthRanges } from "../common/char-widths.ts";
import { type ByteWriter, ByteWriter as Writer } from "../common/bytes.ts";
import { ArrayType, type DataType, EnumType, LowCardinalityType, MapType, NullableType, TupleType, VariantType } from "../types/index.ts";

/** Types whose text can hold any bytes. */
const anyBytes = new Set(["string", "fixed_string", "json", "dynamic", "aggregate_function"]);

/** True if the text of values of a type is always valid UTF-8. */
export function holdsOnlyUtf8(type: DataType): boolean {
	if (type instanceof NullableType || type instanceof LowCardinalityType || type instanceof ArrayType) return holdsOnlyUtf8(type.nested);
	if (type instanceof MapType) return holdsOnlyUtf8(type.key) && holdsOnlyUtf8(type.value);
	if (type instanceof TupleType) return type.elements.every(holdsOnlyUtf8);
	if (type instanceof VariantType) return type.variants.every(holdsOnlyUtf8);
	return !anyBytes.has(type.id) && !(type instanceof EnumType);
}

/** The number of bytes of the character at `position`, or 0 if there is no valid one. */
function charLength(bytes: Uint8Array, position: number, end: number): number {
	const first = bytes[position]!;
	if (first < 0x80) return 1;
	const length = first < 0xc2 ? 0 : first < 0xe0 ? 2 : first < 0xf0 ? 3 : first < 0xf5 ? 4 : 0;
	if (length === 0 || position + length > end) return 0;
	for (let i = 1; i < length; i++) if ((bytes[position + i]! & 0xc0) !== 0x80) return 0;
	const second = bytes[position + 1]!;
	if (first === 0xe0 && second < 0xa0) return 0;
	if (first === 0xed && second > 0x9f) return 0;
	if (first === 0xf0 && second < 0x90) return 0;
	if (first === 0xf4 && second > 0x8f) return 0;
	return length;
}

/** The place of the first byte that is not valid UTF-8, or -1. */
function findInvalid(bytes: Uint8Array, start: number, end: number): number {
	for (let i = start; i < end; ) {
		if (bytes[i]! < 0x80) i++;
		else {
			const length = charLength(bytes, i, end);
			if (length === 0) return i;
			i += length;
		}
	}
	return -1;
}

/** Writes bytes and puts one U+FFFD in the place of each run of bytes that are not valid UTF-8. */
export function writeValidUtf8(output: ByteWriter, bytes: Uint8Array, start = 0, end: number = bytes.length): void {
	let replaced = false;
	for (let i = start; i < end; ) {
		const length = charLength(bytes, i, end);
		if (length > 0) {
			output.append(bytes.subarray(i, i + length));
			replaced = false;
			i += length;
			continue;
		}
		if (!replaced) output.text("\xef\xbf\xbd");
		replaced = true;
		i++;
	}
}

/** Does the same for what `output` holds from `start` on. */
export function fixUtf8(output: ByteWriter, start: number): void {
	const invalid = findInvalid(output.bytes, start, output.length);
	if (invalid < 0) return;
	const rest = output.bytes.slice(invalid, output.length);
	output.length = invalid;
	const fixed = new Writer(rest.length + 16);
	writeValidUtf8(fixed, rest);
	output.append(fixed.view());
}

let widths: Uint8Array | undefined;

/** How many cells of a terminal each character takes. */
function charWidths(): Uint8Array {
	if (widths) return widths;
	widths = new Uint8Array(0x110000).fill(1);
	widths.fill(0, 0, 32);
	widths[127] = 0;
	for (const [ranges, width] of [
		[zeroWidthRanges, 0],
		[doubleWidthRanges, 2],
	] as const) {
		let last = 0;
		for (const range of ranges.split(" ")) {
			const [distance, more] = range.split("-");
			const start = last + Number.parseInt(distance!, 36);
			last = start + (more ? Number.parseInt(more, 36) : 0);
			widths.fill(width, start, last + 1);
		}
	}
	return widths;
}

/** Classes of bytes and the steps between states of a decoder of UTF-8; see https://bjoern.hoehrmann.de/utf-8/decoder/dfa/ */
const classes = new Uint8Array(256);
classes.fill(1, 0x80, 0x90).fill(9, 0x90, 0xa0).fill(7, 0xa0, 0xc0).fill(8, 0xc0, 0xc2).fill(2, 0xc2, 0xe0).fill(3, 0xe0, 0xf0);
classes.fill(6, 0xf1, 0xf4).fill(8, 0xf5);
classes[0xe0] = 10;
classes[0xed] = 4;
classes[0xf0] = 11;
classes[0xf4] = 5;
const accepted = 0;
const rejected = 1;
const steps = [
	"0123587111461111",
	"1111111111111111",
	"1011111010111111",
	"1211111212111111",
	"1111111211111111",
	"1211111112111111",
	"1111111313111111",
	"1311111313111111",
	"1311111111111111",
].map((row) => Uint8Array.from(row, Number));

/** Goes through text until it has `limit` cells. Gives the number of cells, or with a limit how many bytes fit. */
function measure(bytes: Uint8Array, start: number, end: number, prefix: number, limit: number): number {
	const table = charWidths();
	const hasLimit = limit !== Number.POSITIVE_INFINITY;
	let state = accepted;
	let code = 0;
	let inEscape = false;
	let width = 0;
	let back = 0;
	for (let i = start; i < end; i++) {
		for (; i < end && bytes[i]! >= 32 && bytes[i]! <= 126; i++) {
			const byte = bytes[i]!;
			if (!inEscape) width++;
			else if (byte >= 0x40 && byte !== 91) inEscape = false;
		}
		if (width > limit) return i - (width - limit) - start;
		if (i >= end) break;
		const byte = bytes[i]!;
		const type = classes[byte]!;
		code = state === accepted ? (0xff >> type) & byte : (byte & 0x3f) | (code << 6);
		state = steps[state]![type]!;
		if (state === rejected) {
			// Bytes that are not valid take no room.
			state = accepted;
			i -= back;
			back = 0;
		} else if (state === accepted) {
			let next = width;
			if (code === 27) inEscape = true;
			else if (code === 9) next += 8 - ((prefix + width) % 8);
			else next += table[code]!;
			if (next > limit) return i - back - start;
			width = next;
			back = 0;
		} else back++;
	}
	return hasLimit ? end - start : width;
}

/** How many cells of a terminal text takes if there are `prefix` cells in front of it. */
export function textWidth(bytes: Uint8Array, start = 0, end: number = bytes.length, prefix = 0): number {
	return measure(bytes, start, end, prefix, Number.POSITIVE_INFINITY);
}

/** How many bytes of text fit into `limit` cells. */
export function bytesWithinWidth(bytes: Uint8Array, start: number, end: number, limit: number): number {
	return measure(bytes, start, end, 0, limit);
}
