import { parseError } from "./blocks.ts";

/** Decimals of ORC files: numbers of any length, each with a scale of its own. */

const powers: readonly bigint[] = Array.from({ length: 19 }, (_, i) => 10n ** BigInt(i));

export class DecimalReader {
	readonly #stream: Uint8Array;
	/** For messages. */
	readonly #name: string;
	#position = 0;

	constructor(stream: Uint8Array, name: string) {
		this.#stream = stream;
		this.#name = name;
	}

	/** Reads the next number to the words `out[at, at + words)`; bits that have no room are lost. */
	#next(out: Int32Array, at: number, words: number): void {
		const stream = this.#stream;
		let p = this.#position;
		let word = 0;
		let shift = 0;
		let place = 0;
		let byte = 128;
		while (byte >= 128) {
			if (p >= stream.length) throw parseError(`Read past end of stream in Decimal64ColumnReader ${this.#name}`);
			byte = stream[p++]!;
			const bits = byte & 127;
			word |= bits << shift;
			shift += 7;
			if (shift < 32) continue;
			shift -= 32;
			if (place < words) out[at + place++] = word;
			word = bits >> (7 - shift);
		}
		if (place < words) out[at + place++] = word;
		while (place < words) out[at + place++] = 0;
		this.#position = p;
		// The lowest bit is the sign.
		const sign = -(out[at]! & 1);
		for (let k = 0; k < words; k++) {
			const next = k + 1 < words ? out[at + k + 1]! : 0;
			out[at + k] = ((out[at + k]! >>> 1) | (next << 31)) ^ sign;
		}
	}

	/** Reads numbers as pairs of words and brings them to one scale. */
	read64(scales: Int32Array, scale: number, nulls: Uint8Array | undefined): Int32Array {
		const { length } = scales;
		const out = new Int32Array(length * 2);
		let isMixed = false;
		for (let i = 0; i < length; i++) {
			if (nulls?.[i] === 1) continue;
			this.#next(out, 2 * i, 2);
			if (scales[i] !== scale) isMixed = true;
		}
		if (!isMixed) return out;
		const values = new BigInt64Array(out.buffer);
		for (let i = 0; i < length; i++) {
			const step = scale - scales[i]!;
			if (step === 0 || nulls?.[i] === 1) continue;
			const factor = powers[Math.abs(step)];
			if (factor === undefined) throw parseError("Decimal scale out of range");
			values[i] = step > 0 ? values[i]! * factor : values[i]! / factor;
		}
		return out;
	}

	/** Reads numbers of four words. */
	read128(scales: Int32Array, scale: number, nulls: Uint8Array | undefined): Int32Array {
		const { length } = scales;
		const out = new Int32Array(length * 4);
		let isMixed = false;
		for (let i = 0; i < length; i++) {
			if (nulls?.[i] === 1) continue;
			this.#next(out, 4 * i, 4);
			if (scales[i] !== scale) isMixed = true;
		}
		if (!isMixed) return out;
		const words = new BigInt64Array(out.buffer);
		for (let i = 0; i < length; i++) {
			const step = scale - scales[i]!;
			if (step === 0 || nulls?.[i] === 1) continue;
			if (Math.abs(step) > 1000) throw parseError("Decimal scale out of range");
			const value = (words[2 * i + 1]! << 64n) | BigInt.asUintN(64, words[2 * i]!);
			const factor = 10n ** BigInt(Math.abs(step));
			const scaled = step > 0 ? value * factor : value / factor;
			words[2 * i] = BigInt.asIntN(64, scaled);
			words[2 * i + 1] = BigInt.asIntN(64, scaled >> 64n);
		}
		return out;
	}
}
