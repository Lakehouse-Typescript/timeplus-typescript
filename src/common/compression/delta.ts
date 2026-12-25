import { fail } from "../errors.ts";
import { type CodecFamily, type CompressionCodec, call, numberArgument, wholeNumber } from "./codec.ts";
import { copyOf, readValueHeader, valueSize, writeValueHeader } from "./values.ts";

/** Each value less the one before it. */
function writeDifferences(source: Uint8Array, start: number, end: number, size: number, out: Uint8Array, at: number): void {
	if (size === 1) {
		let before = 0;
		for (let i = start; i < end; i++) {
			out[at++] = source[i]! - before;
			before = source[i]!;
		}
		return;
	}
	let changed: Int16Array | Int32Array;
	if (size === 2) {
		changed = new Int16Array(copyOf(source, start, end));
		for (let i = changed.length - 1; i > 0; i--) changed[i]! -= changed[i - 1]!;
	} else {
		changed = new Int32Array(copyOf(source, start, end));
		if (size === 4) for (let i = changed.length - 1; i > 0; i--) changed[i]! -= changed[i - 1]!;
		else {
			for (let i = changed.length - 2; i > 0; i -= 2) {
				const low = changed[i]!;
				const before = changed[i - 2]!;
				changed[i] = low - before;
				changed[i + 1]! -= changed[i - 1]! + Number(low >>> 0 < before >>> 0);
			}
		}
	}
	out.set(new Uint8Array(changed.buffer), at);
}

/** Turns differences back into values. */
function readDifferences(source: Uint8Array, start: number, end: number, size: number, out: Uint8Array, at: number): void {
	if (size === 1) {
		let value = 0;
		for (let i = start; i < end; i++) {
			value += source[i]!;
			out[at++] = value;
		}
		return;
	}
	let changed: Int16Array | Int32Array;
	if (size === 2) {
		changed = new Int16Array(copyOf(source, start, end));
		let value = 0;
		for (let i = 0; i < changed.length; i++) {
			value = (value + changed[i]!) | 0;
			changed[i] = value;
		}
	} else {
		changed = new Int32Array(copyOf(source, start, end));
		let low = 0;
		if (size === 4) {
			for (let i = 0; i < changed.length; i++) {
				low = (low + changed[i]!) | 0;
				changed[i] = low;
			}
		} else {
			let high = 0;
			for (let i = 0; i < changed.length; i += 2) {
				const more = changed[i]!;
				low = (low + more) | 0;
				high = (high + changed[i + 1]! + Number(low >>> 0 < more >>> 0)) | 0;
				changed[i] = low;
				changed[i + 1] = high;
			}
		}
	}
	out.set(new Uint8Array(changed.buffer), at);
}

export function deltaCodec(size: number): CompressionCodec {
	// Without a type the size is not known; bytes are always right.
	const width = size || 1;
	return {
		method: 0x92,
		description: [call("Delta", wholeNumber(size))],
		compresses: false,
		generic: false,
		bound: (bytes) => bytes + 2,
		compress(source, start, end, out, at) {
			const skipped = writeValueHeader(width, source, start, end, out, at);
			writeDifferences(source, start + skipped, end, width, out, at + 2 + skipped);
			return at + 2 + end - start;
		},
		decompress(source, start, end, out, at, limit) {
			const width = readValueHeader(source, start, end, out, at, limit);
			const skipped = (limit - at) % width;
			const size = end - start - 2 - skipped;
			if (![1, 2, 4, 8].includes(width)) return;
			if (size % width !== 0) fail("CANNOT_DECOMPRESS", `Cannot delta decompress, data size ${size}  is not aligned to ${width}`);
			if (size > limit - at - skipped) fail("CANNOT_DECOMPRESS", "Cannot decompress the data");
			readDifferences(source, start + 2 + skipped, end, width, out, at + skipped);
		},
	};
}

export const delta: CodecFamily = {
	name: "Delta",
	method: 0x92,
	make(args, type) {
		if (args && args.length > 0) {
			if (args.length > 1) fail("ILLEGAL_SYNTAX_FOR_CODEC_TYPE", `Delta codec must have 1 parameter, given ${args.length}`);
			const size = numberArgument(args[0]!, "Delta codec");
			if (![1, 2, 4, 8].includes(size)) {
				fail("ILLEGAL_CODEC_PARAMETER", `Delta value for delta codec can be 1, 2, 4 or 8, given ${size}`);
			}
			return deltaCodec(size);
		}
		return deltaCodec(type ? valueSize("Delta", type) : 0);
	},
};
