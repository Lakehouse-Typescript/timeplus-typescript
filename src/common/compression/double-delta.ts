import { fail } from "../errors.ts";
import { HighBitReader, HighBitWriter } from "./bits.ts";
import { type CodecFamily, type CompressionCodec, identifier } from "./codec.ts";
import { readValueHeader, valueSize, writeValueHeader } from "./values.ts";

/**
 * How a change of the difference is stored: the prefix and its length, and the bits of the data with the sign. No change is a single 0.
 * The value has to be greater than `-limit` and less than `limit + 1`.
 */
const forms = [
	{ limit: 63, prefix: 0b10, prefixBits: 2, dataBits: 7 },
	{ limit: 255, prefix: 0b110, prefixBits: 3, dataBits: 9 },
	{ limit: 2047, prefix: 0b1110, prefixBits: 4, dataBits: 12 },
] as const;

function writeSmallChange(writer: HighBitWriter, change: number): void {
	const negative = change < 0 ? 1 : 0;
	const size = Math.abs(change) - 1;
	for (const { limit, prefix, prefixBits, dataBits } of forms) {
		if (change <= -limit || change > limit) continue;
		writer.write(prefix, prefixBits);
		writer.write((negative << (dataBits - 1)) | size, dataBits);
		return;
	}
	if (change > -0x8000_0000 && change < 0x7fff_ffff) {
		writer.write((0b11110 << 1) | negative, 6);
		writer.write(size, 31);
	} else {
		writer.write((0b11111 << 1) | negative, 6);
		writer.write(0, 31);
		writer.write(size, 32);
	}
}

/** Puts a number of 1, 2 or 4 bytes into the range of signed numbers of this size. */
function signed(value: number, shift: number): number {
	return (value << shift) >> shift;
}

function load(source: Uint8Array, at: number, size: number): number {
	let value = 0;
	for (let i = 0; i < size; i++) value |= source[at + i]! << (8 * i);
	return value;
}

function store(out: Uint8Array, at: number, size: number, value: number): void {
	for (let i = 0; i < size; i++) out[at + i] = value >>> (8 * i);
}

function compressSmall(source: Uint8Array, start: number, end: number, size: number, out: Uint8Array, at: number): number {
	const shift = 32 - 8 * size;
	let value = load(source, start, size);
	store(out, at, size, value);
	if (start + size >= end) return at + size;
	let next = load(source, start + size, size);
	let difference = (next - value) | 0;
	value = next;
	store(out, at + size, size, difference);
	const writer = new HighBitWriter(out, at + 2 * size);
	for (let p = start + 2 * size; p < end; p += size) {
		next = load(source, p, size);
		const now = (next - value) | 0;
		const change = signed(now - difference, shift);
		if (change === 0) writer.write(0, 1);
		else writeSmallChange(writer, change);
		difference = now;
		value = next;
	}
	return writer.finish();
}

/** The same for values of 8 bytes, as low and high words. */
function compressLong(source: Uint8Array, start: number, end: number, out: Uint8Array, at: number): number {
	const view = new DataView(source.buffer, source.byteOffset, source.byteLength);
	for (let i = 0; i < 8; i++) out[at + i] = source[start + i]!;
	if (start + 8 >= end) return at + 8;
	let low = view.getInt32(start, true);
	let high = view.getInt32(start + 4, true);
	let nextLow = view.getInt32(start + 8, true);
	let nextHigh = view.getInt32(start + 12, true);
	let deltaLow = (nextLow - low) | 0;
	let deltaHigh = (nextHigh - high - Number(nextLow >>> 0 < low >>> 0)) | 0;
	store(out, at + 8, 4, deltaLow);
	store(out, at + 12, 4, deltaHigh);
	const writer = new HighBitWriter(out, at + 16);
	for (let p = start + 16; p < end; p += 8) {
		low = nextLow;
		high = nextHigh;
		nextLow = view.getInt32(p, true);
		nextHigh = view.getInt32(p + 4, true);
		const nowLow = (nextLow - low) | 0;
		const nowHigh = (nextHigh - high - Number(nextLow >>> 0 < low >>> 0)) | 0;
		let changeLow = (nowLow - deltaLow) | 0;
		let changeHigh = (nowHigh - deltaHigh - Number(nowLow >>> 0 < deltaLow >>> 0)) | 0;
		deltaLow = nowLow;
		deltaHigh = nowHigh;
		if (changeHigh === changeLow >> 31) {
			if (changeLow === 0) {
				writer.write(0, 1);
				continue;
			}
			if (changeLow !== -0x8000_0000 && changeLow !== 0x7fff_ffff) {
				writeSmallChange(writer, changeLow);
				continue;
			}
		}
		const negative = changeHigh < 0 ? 1 : 0;
		if (negative === 1) {
			changeLow = -changeLow | 0;
			changeHigh = (~changeHigh + Number(changeLow === 0)) | 0;
		}
		writer.write((0b11111 << 1) | negative, 6);
		writer.write(changeHigh - Number(changeLow === 0), 31);
		writer.write(changeLow - 1, 32);
	}
	return writer.finish();
}

function decompressSmall(source: Uint8Array, p: number, end: number, count: number, size: number, out: Uint8Array, o: number): void {
	let value = load(source, p, size);
	store(out, o, size, value);
	p += size;
	if (p + size > end || count < 2) return;
	let difference = load(source, p, size);
	value += difference;
	store(out, o + size, size, value);
	const reader = new HighBitReader(source, p + size, end);
	for (let i = 2; i < count && !reader.atEnd; i++) {
		if (reader.read(1) === 1) {
			const dataBits = reader.read(1) === 0 ? 7 : reader.read(1) === 0 ? 9 : reader.read(1) === 0 ? 12 : reader.read(1) === 0 ? 32 : 64;
			const negative = reader.read(1);
			if (dataBits === 64) reader.read(31);
			const change = (reader.read(dataBits === 64 ? 32 : dataBits - 1) + 1) | 0;
			difference = (difference + (negative === 1 ? -change : change)) | 0;
		}
		value = (value + difference) | 0;
		store(out, o + i * size, size, value);
	}
}

function decompressLong(source: Uint8Array, p: number, end: number, count: number, out: Uint8Array, o: number): void {
	const from = new DataView(source.buffer, source.byteOffset, source.byteLength);
	const to = new DataView(out.buffer, out.byteOffset, out.byteLength);
	let low = from.getInt32(p, true);
	let high = from.getInt32(p + 4, true);
	to.setInt32(o, low, true);
	to.setInt32(o + 4, high, true);
	if (p + 16 > end || count < 2) return;
	let deltaLow = from.getInt32(p + 8, true);
	let deltaHigh = from.getInt32(p + 12, true);
	const reader = new HighBitReader(source, p + 16, end);
	for (let i = 1; ; ) {
		low = (low + deltaLow) | 0;
		high = (high + deltaHigh + Number(low >>> 0 < deltaLow >>> 0)) | 0;
		to.setInt32(o + 8 * i, low, true);
		to.setInt32(o + 8 * i + 4, high, true);
		if (++i >= count || reader.atEnd) return;
		if (reader.read(1) === 0) continue;
		const dataBits = reader.read(1) === 0 ? 7 : reader.read(1) === 0 ? 9 : reader.read(1) === 0 ? 12 : reader.read(1) === 0 ? 32 : 64;
		const negative = reader.read(1);
		let changeHigh = dataBits === 64 ? reader.read(31) : 0;
		let changeLow = (reader.read(dataBits === 64 ? 32 : dataBits - 1) + 1) | 0;
		changeHigh = (changeHigh + Number(changeLow === 0)) | 0;
		if (negative === 1) {
			changeLow = -changeLow | 0;
			changeHigh = (~changeHigh + Number(changeLow === 0)) | 0;
		}
		deltaLow = (deltaLow + changeLow) | 0;
		deltaHigh = (deltaHigh + changeHigh + Number(deltaLow >>> 0 < changeLow >>> 0)) | 0;
	}
}

function doubleDeltaCodec(valueBytes: number): CompressionCodec {
	const size = valueBytes || 1;
	return {
		method: 0x94,
		description: [identifier("DoubleDelta")],
		detail: valueBytes,
		compresses: true,
		generic: false,
		// A value takes at most 69 bits.
		bound: (bytes) => 2 + size + 4 + 2 * size + Math.ceil((Math.ceil(bytes / size) * (size === 8 ? 69 : 37)) / 8),
		compress(source, start, end, out, at) {
			const skipped = writeValueHeader(size, source, start, end, out, at);
			start += skipped;
			at += 2 + skipped;
			store(out, at, 4, (end - start) / size);
			at += 4;
			if (start >= end) return at;
			return size === 8 ? compressLong(source, start, end, out, at) : compressSmall(source, start, end, size, out, at);
		},
		decompress(source, start, end, out, at, limit) {
			const size = readValueHeader(source, start, end, out, at, limit);
			const skipped = (limit - at) % size;
			const p = start + 2 + skipped;
			if (![1, 2, 4, 8].includes(size) || p + 4 > end) return;
			const count = load(source, p, 4) >>> 0;
			at += skipped;
			if (count === 0 || p + 4 + size > end) return;
			if (count * size > limit - at) fail("CANNOT_DECOMPRESS", "Cannot decompress the data");
			if (size === 8) decompressLong(source, p + 4, end, count, out, at);
			else decompressSmall(source, p + 4, end, count, size, out, at);
		},
	};
}

export const doubleDelta: CodecFamily = {
	name: "DoubleDelta",
	method: 0x94,
	make(args, type) {
		if (args) fail("BAD_ARGUMENTS", "Codec DoubleDelta does not accept any arguments");
		return doubleDeltaCodec(type ? valueSize("DoubleDelta", type) : 0);
	},
};
