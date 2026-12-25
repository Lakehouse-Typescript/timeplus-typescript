import { fail } from "../errors.ts";
import { HighBitReader, HighBitWriter } from "./bits.ts";
import { type CodecFamily, type CompressionCodec, identifier } from "./codec.ts";
import { readValueHeader, valueSize, writeValueHeader } from "./values.ts";

/** Bits for the number of leading zeros by the size of the values; the number of data bits takes one more. */
const zeroBits: Record<number, number> = { 1: 3, 2: 4, 4: 5, 8: 6 };

function loadLow(source: Uint8Array, at: number, size: number): number {
	let value = 0;
	for (let i = 0; i < size && i < 4; i++) value |= source[at + i]! << (8 * i);
	return value;
}

function loadHigh(source: Uint8Array, at: number, size: number): number {
	return size === 8 ? loadLow(source, at + 4, 4) : 0;
}

function store(out: Uint8Array, at: number, size: number, low: number, high: number): void {
	for (let i = 0; i < size; i++) out[at + i] = i < 4 ? low >>> (8 * i) : high >>> (8 * i - 32);
}

/** Writes `count` bits of a 64-bit number from the bit `from` on. */
function writePart(writer: HighBitWriter, low: number, high: number, from: number, count: number): void {
	if (from >= 32) {
		writer.write(high >>> (from - 32), count);
		return;
	}
	if (from > 0) {
		low = (low >>> from) | (high << (32 - from));
		high >>>= from;
	}
	if (count > 32) {
		writer.write(high, count - 32);
		writer.write(low, 32);
	} else writer.write(low, count);
}

function compressValues(source: Uint8Array, start: number, end: number, size: number, out: Uint8Array, at: number): number {
	const width = 8 * size;
	const leadingBits = zeroBits[size]!;
	let low = loadLow(source, start, size);
	let high = loadHigh(source, start, size);
	store(out, at, size, low, high);
	const writer = new HighBitWriter(out, at + size);
	/** The bits of the last change that was written with its place. */
	let leading = 0;
	let trailing = 0;
	let count = 0;
	for (let p = start + size; p < end; p += size) {
		const nextLow = loadLow(source, p, size);
		const nextHigh = loadHigh(source, p, size);
		const changeLow = nextLow ^ low;
		const changeHigh = nextHigh ^ high;
		low = nextLow;
		high = nextHigh;
		if (changeLow === 0 && changeHigh === 0) {
			writer.write(0, 1);
			continue;
		}
		const zerosInFront = (changeHigh !== 0 ? Math.clz32(changeHigh) : 32 + Math.clz32(changeLow)) - 64 + width;
		const zerosBehind = changeLow !== 0 ? 31 - Math.clz32(changeLow & -changeLow) : 63 - Math.clz32(changeHigh & -changeHigh);
		if (count !== 0 && leading <= zerosInFront && trailing <= zerosBehind) writer.write(0b10, 2);
		else {
			leading = zerosInFront;
			trailing = zerosBehind;
			count = width - leading - trailing;
			writer.write(0b11, 2);
			writer.write(leading, leadingBits);
			writer.write(count, leadingBits + 1);
		}
		writePart(writer, changeLow, changeHigh, trailing, count);
	}
	return writer.finish();
}

function decompressValues(
	source: Uint8Array,
	p: number,
	end: number,
	count: number,
	size: number,
	out: Uint8Array,
	o: number,
	limit: number,
): void {
	const width = 8 * size;
	const leadingBits = zeroBits[size]!;
	let low = loadLow(source, p, size);
	let high = loadHigh(source, p, size);
	store(out, o, size, low, high);
	const reader = new HighBitReader(source, p + size, end);
	let bits = 0;
	let trailing = 0;
	let leading = 0;
	for (let i = 1; i < count && !reader.atEnd; i++) {
		if (reader.read(1) === 1) {
			if (reader.read(1) === 1) {
				leading = reader.read(leadingBits);
				bits = reader.read(leadingBits + 1);
				trailing = width - leading - bits;
			}
			if ((leading === 0 && bits === 0 && trailing === 0) || trailing < 0 || bits > 64) {
				fail("CANNOT_DECOMPRESS", "Cannot decompress gorilla-encoded data: corrupted input data.");
			}
			let changeHigh = bits > 32 ? reader.read(bits - 32) : 0;
			let changeLow = reader.read(Math.min(bits, 32));
			if (trailing >= 32) {
				changeHigh = changeLow << (trailing - 32);
				changeLow = 0;
			} else if (trailing > 0) {
				changeHigh = (changeHigh << trailing) | (changeLow >>> (32 - trailing));
				changeLow <<= trailing;
			}
			low ^= changeLow;
			high ^= changeHigh;
		}
		o += size;
		if (o + size > limit) fail("CANNOT_DECOMPRESS", "Cannot decompress the data");
		store(out, o, size, low, high);
	}
}

function gorillaCodec(valueBytes: number): CompressionCodec {
	const size = valueBytes || 1;
	return {
		method: 0x95,
		description: [identifier("Gorilla")],
		detail: valueBytes,
		compresses: true,
		generic: false,
		bound: (bytes) => 2 + size + 4 + size + Math.ceil((Math.ceil(bytes / size) * (2 + 2 * zeroBits[size]! + 1 + 8 * size) + 8) / 8),
		compress(source, start, end, out, at) {
			const skipped = writeValueHeader(size, source, start, end, out, at);
			start += skipped;
			at += 2 + skipped;
			store(out, at, 4, (end - start) / size, 0);
			return start < end ? compressValues(source, start, end, size, out, at + 4) : at + 4;
		},
		decompress(source, start, end, out, at, limit) {
			const size = readValueHeader(source, start, end, out, at, limit);
			const skipped = (limit - at) % size;
			const p = start + 2 + skipped;
			if (zeroBits[size] === undefined || p + 4 + size > end) return;
			const count = loadLow(source, p, 4) >>> 0;
			if (count === 0 || at + skipped + size > limit) return;
			decompressValues(source, p + 4, end, count, size, out, at + skipped, limit);
		},
	};
}

export const gorilla: CodecFamily = {
	name: "Gorilla",
	method: 0x95,
	make(args, type) {
		if (args) fail("BAD_ARGUMENTS", "Codec Gorilla does not accept any arguments");
		return gorillaCodec(type ? valueSize("Gorilla", type, "Delta") : 0);
	},
};
