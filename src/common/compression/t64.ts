import type { DataType } from "../../types/index.ts";
import { fail } from "../errors.ts";
import { type CodecFamily, type CompressionCodec, call, identifier } from "./codec.ts";
import { copyOf } from "./values.ts";

/** The numbers that stand for types in a block, with the size of the values and if they have a sign. */
const kinds: Partial<Record<DataType["id"], { number: number; size: number; signed: boolean }>> = {
	uint8: { number: 1, size: 1, signed: false },
	bool: { number: 1, size: 1, signed: false },
	uint16: { number: 2, size: 2, signed: false },
	uint32: { number: 3, size: 4, signed: false },
	uint64: { number: 4, size: 8, signed: false },
	int8: { number: 6, size: 1, signed: true },
	int16: { number: 7, size: 2, signed: true },
	int32: { number: 8, size: 4, signed: true },
	int64: { number: 9, size: 8, signed: true },
	date: { number: 13, size: 2, signed: false },
	datetime: { number: 14, size: 4, signed: false },
	datetime64: { number: 15, size: 8, signed: true },
	enum8: { number: 17, size: 1, signed: false },
	enum16: { number: 18, size: 2, signed: false },
	decimal32: { number: 19, size: 4, signed: true },
	decimal64: { number: 20, size: 8, signed: true },
};
const kindByNumber = new Map(Object.values(kinds).map((kind) => [kind.number, kind]));

const HEADER = 1 + 2 * 8;
/** Values are packed 64 at a time. */
const GROUP = 64;

/**
 * Turns the bits of 64 bytes: the bits 0 of all bytes come first, then the bits 1 and so on. Doing it twice gives the same bytes, apart from the
 * order in which they are read and written.
 */
function turnBits(from: Uint8Array, at: number, to: Uint8Array, place: number, back: boolean): void {
	for (let i = 0; i < 8; i++) {
		// 8 bytes that belong together lie next to each other on one side, and 8 bytes apart on the other.
		const first = back ? at + i : at + 8 * i;
		const step = back ? 8 : 1;
		let low = from[first]! | (from[first + step]! << 8) | (from[first + 2 * step]! << 16) | (from[first + 3 * step]! << 24);
		let high = from[first + 4 * step]! | (from[first + 5 * step]! << 8) | (from[first + 6 * step]! << 16) | (from[first + 7 * step]! << 24);
		let t = (low ^ (low >>> 7)) & 0x00aa00aa;
		low ^= t ^ (t << 7);
		t = (high ^ (high >>> 7)) & 0x00aa00aa;
		high ^= t ^ (t << 7);
		t = (low ^ (low >>> 14)) & 0x0000cccc;
		low ^= t ^ (t << 14);
		t = (high ^ (high >>> 14)) & 0x0000cccc;
		high ^= t ^ (t << 14);
		t = (low ^ ((low >>> 28) | (high << 4))) & 0xf0f0f0f0;
		low ^= t;
		high ^= t >>> 4;
		const target = back ? place + 8 * i : place + i;
		const stride = back ? 1 : 8;
		for (let k = 0; k < 4; k++) {
			to[target + k * stride] = low >>> (8 * k);
			to[target + (k + 4) * stride] = high >>> (8 * k);
		}
	}
}

/** Number of the low bits in which the values between two bounds can differ, with one for the sign if there are values of both kinds. */
function usedBits(min: bigint, max: bigint): number {
	const length = (value: bigint): number => (value === 0n ? 0 : value.toString(2).length);
	if (min < 0n && max >= 0n) return length(min + max >= 0n ? max : ~min) + 1;
	return length(BigInt.asUintN(64, min ^ max));
}

function compressValues(
	source: Uint8Array,
	start: number,
	end: number,
	size: number,
	signed: boolean,
	bitwise: boolean,
	out: Uint8Array,
	at: number,
): number {
	const { min, max } = bounds(source, start, end, size, signed);
	const head = new DataView(out.buffer, out.byteOffset, out.byteLength);
	head.setBigInt64(at, BigInt.asIntN(64, min), true);
	head.setBigInt64(at + 8, BigInt.asIntN(64, max), true);
	at += 16;
	const bits = usedBits(min, max);
	if (bits === 0) return at;
	const fullBytes = bits >> 3;
	const rest = bits & 7;
	/** Byte 0 of all values of a group, then byte 1 and so on. */
	const planes = new Uint8Array(8 * GROUP);
	const turned = new Uint8Array(GROUP);
	for (let p = start; p < end; p += size * GROUP) {
		const count = Math.min((end - p) / size, GROUP);
		if (count < GROUP) planes.fill(0);
		const used = fullBytes + (rest > 0 ? 1 : 0);
		for (let k = 0; k < used; k++) for (let i = 0, from = p + k; i < count; i++, from += size) planes[k * GROUP + i] = source[from]!;
		for (let k = 0; k < fullBytes; k++, at += GROUP) {
			if (bitwise) turnBits(planes, k * GROUP, out, at, false);
			else for (let i = 0; i < GROUP; i++) out[at + i] = planes[k * GROUP + i]!;
		}
		if (rest > 0) {
			turnBits(planes, fullBytes * GROUP, turned, 0, false);
			for (let i = 0; i < rest * 8; i++) out[at + i] = turned[i]!;
			at += rest * 8;
		}
	}
	return at;
}

/** The least and the greatest value. */
function bounds(source: Uint8Array, start: number, end: number, size: number, signed: boolean): { min: bigint; max: bigint } {
	const bytes = copyOf(source, start, end);
	if (size === 8) {
		const words = new Int32Array(bytes);
		// With the top bit turned, signed numbers have the order of unsigned ones.
		const flip = signed ? 0x8000_0000 : 0;
		let min = 0;
		let max = 0;
		let minHigh = (words[1]! ^ flip) >>> 0;
		let maxHigh = minHigh;
		let minLow = words[0]! >>> 0;
		let maxLow = minLow;
		for (let i = 2; i < words.length; i += 2) {
			const high = (words[i + 1]! ^ flip) >>> 0;
			const low = words[i]! >>> 0;
			if (high < minHigh || (high === minHigh && low < minLow)) {
				minHigh = high;
				minLow = low;
				min = i;
			}
			if (high > maxHigh || (high === maxHigh && low > maxLow)) {
				maxHigh = high;
				maxLow = low;
				max = i;
			}
		}
		const values = signed ? new BigInt64Array(bytes) : new BigUint64Array(bytes);
		return { min: values[min >> 1]!, max: values[max >> 1]! };
	}
	const Values =
		size === 1 ? (signed ? Int8Array : Uint8Array) : size === 2 ? (signed ? Int16Array : Uint16Array) : signed ? Int32Array : Uint32Array;
	const values = new Values(bytes);
	let min = values[0]!;
	let max = min;
	for (let i = 1; i < values.length; i++) {
		const value = values[i]!;
		if (value < min) min = value;
		if (value > max) max = value;
	}
	return { min: BigInt(min), max: BigInt(max) };
}

function decompressValues(
	source: Uint8Array,
	p: number,
	end: number,
	size: number,
	signed: boolean,
	bitwise: boolean,
	out: Uint8Array,
	at: number,
	limit: number,
): void {
	if (end - p < 16) fail("CANNOT_DECOMPRESS", `Cannot decompress, data size ${end - p} is less then T64 header`);
	if ((limit - at) % size !== 0) fail("CANNOT_DECOMPRESS", `Cannot decompress, unexpected uncompressed size ${limit - at}`);
	const head = new DataView(source.buffer, source.byteOffset, source.byteLength);
	const min = signed ? head.getBigInt64(p, true) : head.getBigUint64(p, true);
	const max = signed ? head.getBigInt64(p + 8, true) : head.getBigUint64(p + 8, true);
	p += 16;
	const bits = usedBits(min, max);
	const to = new DataView(out.buffer, out.byteOffset, out.byteLength);
	if (bits === 0) {
		const value = new Uint8Array(BigUint64Array.of(BigInt.asUintN(64, min)).buffer);
		for (let o = at; o < limit; o += size) for (let k = 0; k < size; k++) out[o + k] = value[k]!;
		return;
	}
	const groupBytes = 8 * bits;
	const count = (limit - at) / size;
	if (p >= end || (end - p) % groupBytes !== 0) {
		fail("CANNOT_DECOMPRESS", `Cannot decompress, data size ${end - p} is not multiplier of ${groupBytes}`);
	}
	if ((end - p) / groupBytes < Math.ceil(count / GROUP)) fail("CANNOT_DECOMPRESS", "Cannot decompress with T64");

	const all = (1n << 64n) - 1n;
	const top = bits < 64 ? (all << BigInt(bits)) & all : 0n;
	const lowWord = (value: bigint): number => Number(BigInt.asIntN(32, value));
	/** The bits above those that are stored: one choice for negative numbers (or all), and one for the others. */
	const upper = BigInt.asUintN(64, min) & top;
	const upperLow = lowWord(upper);
	const upperHigh = lowWord(upper >> 32n);
	const bothSigns = min < 0n && max >= 0n && bits < 64;
	const other = bothSigns ? BigInt.asUintN(64, max) & top : upper;
	const otherLow = lowWord(other);
	const otherHigh = lowWord(other >> 32n);
	const sign = 1n << BigInt(bits - 1);
	const signLow = bothSigns ? lowWord(sign) : 0;
	const signHigh = bothSigns ? lowWord(sign >> 32n) : 0;

	const fullBytes = bits >> 3;
	const rest = bits & 7;
	const planes = new Uint8Array(8 * GROUP);
	const turned = new Uint8Array(GROUP);
	for (let done = 0; done < count; done += GROUP) {
		for (let k = 0; k < fullBytes; k++, p += GROUP) {
			if (bitwise) turnBits(source, p, planes, k * GROUP, true);
			else for (let i = 0; i < GROUP; i++) planes[k * GROUP + i] = source[p + i]!;
		}
		if (rest > 0) {
			turned.fill(0);
			for (let i = 0; i < rest * 8; i++) turned[i] = source[p + i]!;
			turnBits(turned, 0, planes, fullBytes * GROUP, true);
			p += rest * 8;
		}
		const stop = Math.min(GROUP, count - done);
		for (let i = 0; i < stop; i++, at += size) {
			let low = planes[i]! | (planes[GROUP + i]! << 8) | (planes[2 * GROUP + i]! << 16) | (planes[3 * GROUP + i]! << 24);
			let high = planes[4 * GROUP + i]! | (planes[5 * GROUP + i]! << 8) | (planes[6 * GROUP + i]! << 16) | (planes[7 * GROUP + i]! << 24);
			if (bothSigns && (low & signLow) === 0 && (high & signHigh) === 0) {
				low |= otherLow;
				high |= otherHigh;
			} else {
				low |= upperLow;
				high |= upperHigh;
			}
			if (size === 1) out[at] = low;
			else if (size === 2) to.setInt16(at, low, true);
			else {
				to.setInt32(at, low, true);
				if (size === 8) to.setInt32(at + 4, high, true);
			}
		}
	}
}

function t64Codec(kind: { number: number; size: number; signed: boolean } | undefined, bitwise: boolean): CompressionCodec {
	return {
		method: 0x93,
		description: [bitwise ? call("T64", { type: "string", value: "bit" }) : identifier("T64")],
		detail: kind?.number ?? 0,
		compresses: true,
		generic: false,
		bound: (size) => size + 8 * GROUP + HEADER,
		compress(source, start, end, out, at) {
			if (!kind) return fail("LOGICAL_ERROR", "Type is not supported by T64 codec: 0");
			const { size, signed } = kind;
			if ((end - start) % size !== 0) {
				fail("CANNOT_COMPRESS", `Cannot compress, data size ${end - start} is not multiplier of ${size}`);
			}
			out[at] = kind.number | (bitwise ? 0x80 : 0);
			return compressValues(source, start, end, size, signed, bitwise, out, at + 1);
		},
		decompress(source, start, end, out, at, limit) {
			if (start >= end) fail("CANNOT_DECOMPRESS", "Cannot decompress with T64");
			const first = source[start]!;
			const kind = kindByNumber.get(first & 0x7f);
			if (!kind) return fail("LOGICAL_ERROR", `Bad magic number in T64 codec: ${first & 0x7f}`);
			decompressValues(source, start + 1, end, kind.size, kind.signed, first >= 0x80, out, at, limit);
		},
	};
}

export const t64: CodecFamily = {
	name: "T64",
	method: 0x93,
	make(args, type) {
		let bitwise = false;
		if (args && args.length > 0) {
			if (args.length > 1) fail("ILLEGAL_SYNTAX_FOR_CODEC_TYPE", `T64 support zero or one parameter, given ${args.length}`);
			const argument = args[0]!;
			if (argument.kind !== "literal") return fail("ILLEGAL_CODEC_PARAMETER", "Wrong modification for T64. Expected: 'bit', 'byte')");
			const { value } = argument;
			if (value.type !== "string") return fail("BAD_GET", `Bad get: has ${value.type}, requested String`);
			if (value.value !== "bit" && value.value !== "byte") fail("ILLEGAL_CODEC_PARAMETER", `Wrong modification for T64: ${value.value}`);
			bitwise = value.value === "bit";
		}
		const kind = type && kinds[type.id];
		if (type && !kind) fail("ILLEGAL_SYNTAX_FOR_CODEC_TYPE", `T64 codec is not supported for specified type ${type.name}`);
		return t64Codec(kind, bitwise);
	},
};
