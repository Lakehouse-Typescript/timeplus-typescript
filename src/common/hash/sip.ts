/** SipHash 2-4 with results of 64 and 128 bits. The 128-bit result is Proton's own form, not that of the reference code. */
import { writeString } from "../bstr.ts";
import { carry, type HashInto, joinWords, toBigInt64, toBigInt128, viewOf } from "./words.ts";

/** Mixes `count` words of 8 bytes into the state (v0 to v3, each as low and high word). The last call for a hash adds four empty rounds. */
function absorb(state: Int32Array, view: DataView, start: number, count: number, last: boolean): void {
	let v0l = state[0]!;
	let v0h = state[1]!;
	let v1l = state[2]!;
	let v1h = state[3]!;
	let v2l = state[4]!;
	let v2h = state[5]!;
	let v3l = state[6]!;
	let v3h = state[7]!;
	const end = start + count * 8;
	const stop = last ? end + 16 : end;
	for (let p = start; p < stop; p += 8) {
		let low = 0;
		let top = 0;
		if (p < end) {
			low = view.getInt32(p, true);
			top = view.getInt32(p + 4, true);
		} else if (p === end) v2l ^= 0xff;
		v3l ^= low;
		v3h ^= top;
		for (let round = 0; round < 2; round++) {
			let t = (v0l + v1l) | 0;
			v0h = (v0h + v1h + carry(t, v1l)) | 0;
			v0l = t;
			t = ((v1l << 13) | (v1h >>> 19)) ^ v0l;
			v1h = ((v1h << 13) | (v1l >>> 19)) ^ v0h;
			v1l = t;
			t = v0l;
			v0l = v0h;
			v0h = t;

			t = (v2l + v3l) | 0;
			v2h = (v2h + v3h + carry(t, v3l)) | 0;
			v2l = t;
			t = ((v3l << 16) | (v3h >>> 16)) ^ v2l;
			v3h = ((v3h << 16) | (v3l >>> 16)) ^ v2h;
			v3l = t;

			t = (v0l + v3l) | 0;
			v0h = (v0h + v3h + carry(t, v3l)) | 0;
			v0l = t;
			t = ((v3l << 21) | (v3h >>> 11)) ^ v0l;
			v3h = ((v3h << 21) | (v3l >>> 11)) ^ v0h;
			v3l = t;

			t = (v2l + v1l) | 0;
			v2h = (v2h + v1h + carry(t, v1l)) | 0;
			v2l = t;
			t = ((v1l << 17) | (v1h >>> 15)) ^ v2l;
			v1h = ((v1h << 17) | (v1l >>> 15)) ^ v2h;
			v1l = t;
			t = v2l;
			v2l = v2h;
			v2h = t;
		}
		v0l ^= low;
		v0h ^= top;
	}
	state[0] = v0l;
	state[1] = v0h;
	state[2] = v1l;
	state[3] = v1h;
	state[4] = v2l;
	state[5] = v2h;
	state[6] = v3l;
	state[7] = v3h;
}

/** A hash of bytes that come in parts. After a result was taken, {@link reset} it to start over. */
export class SipHash {
	readonly #state = new Int32Array(8);
	/** The last bytes that do not fill a word yet. */
	readonly #rest = new Uint8Array(8);
	readonly #restView = new DataView(this.#rest.buffer);
	#length = 0;

	constructor(key0 = 0n, key1 = 0n) {
		this.reset(key0, key1);
	}

	reset(key0 = 0n, key1 = 0n): this {
		const state = this.#state;
		state[0] = 0x70736575;
		state[1] = 0x736f6d65;
		state[2] = 0x6e646f6d;
		state[3] = 0x646f7261;
		state[4] = 0x6e657261;
		state[5] = 0x6c796765;
		state[6] = 0x79746573;
		state[7] = 0x74656462;
		if (key0 !== 0n || key1 !== 0n) {
			const keys = new Int32Array(BigUint64Array.of(key0, key1, key0, key1).buffer);
			for (let i = 0; i < 8; i++) state[i]! ^= keys[i]!;
		}
		this.#length = 0;
		this.#restView.setInt32(0, 0, true);
		this.#restView.setInt32(4, 0, true);
		return this;
	}

	/** Adds bytes `[start, end)`. */
	update(bytes: Uint8Array, start = 0, end: number = bytes.length): void {
		const rest = this.#rest;
		let p = start;
		let filled = this.#length & 7;
		this.#length += end - start;
		if (filled !== 0) {
			while (filled < 8 && p < end) rest[filled++] = bytes[p++]!;
			if (filled < 8) return;
			absorb(this.#state, this.#restView, 0, 1, false);
		}
		const words = (end - p) >>> 3;
		if (words > 0) absorb(this.#state, viewOf(bytes), p, words, false);
		p += words * 8;
		this.#restView.setInt32(0, 0, true);
		this.#restView.setInt32(4, 0, true);
		for (let i = 0; p < end; i++, p++) rest[i] = bytes[p]!;
	}

	updateText(text: string): void {
		const bytes = text.length <= 64 ? small : new Uint8Array(text.length);
		writeString(bytes, 0, text);
		this.update(bytes, 0, text.length);
	}

	updateU8(value: number): void {
		small[0] = value;
		this.update(small, 0, 1);
	}

	updateU16(value: number): void {
		smallView.setInt16(0, value, true);
		this.update(small, 0, 2);
	}

	updateU32(value: number): void {
		smallView.setInt32(0, value, true);
		this.update(small, 0, 4);
	}

	/** Adds a 64-bit integer. */
	updateWords(low: number, top: number): void {
		smallView.setInt32(0, low, true);
		smallView.setInt32(4, top, true);
		if ((this.#length & 7) === 0) {
			absorb(this.#state, smallView, 0, 1, false);
			this.#length += 8;
		} else this.update(small, 0, 8);
	}

	updateU64(value: bigint): void {
		smallView.setBigInt64(0, value, true);
		this.update(small, 0, 8);
	}

	updateF32(value: number): void {
		smallView.setFloat32(0, value, true);
		this.update(small, 0, 4);
	}

	updateF64(value: number): void {
		smallView.setFloat64(0, value, true);
		this.update(small, 0, 8);
	}

	/** Ends the hash and writes its two words. */
	finish64(out: Int32Array, at = 0): void {
		const state = this.#finish();
		out[at] = state[0]! ^ state[2]! ^ state[4]! ^ state[6]!;
		out[at + 1] = state[1]! ^ state[3]! ^ state[5]! ^ state[7]!;
	}

	/** Ends the hash and writes its four words. */
	finish128(out: Int32Array, at = 0): void {
		const state = this.#finish();
		out[at] = state[0]! ^ state[2]!;
		out[at + 1] = state[1]! ^ state[3]!;
		out[at + 2] = state[4]! ^ state[6]!;
		out[at + 3] = state[5]! ^ state[7]!;
	}

	/** Ends the hash. */
	get64(): bigint {
		this.finish64(result);
		return joinWords(result[0]!, result[1]!);
	}

	/** Ends the hash. The first 8 bytes of the result are the low half. */
	get128(): bigint {
		this.finish128(result);
		return joinWords(result[0]!, result[1]!) | (joinWords(result[2]!, result[3]!) << 64n);
	}

	#finish(): Int32Array {
		const state = this.#state;
		this.#rest[7] = this.#length;
		absorb(state, this.#restView, 0, 1, true);
		return state;
	}
}

const small = new Uint8Array(64);
const smallView = new DataView(small.buffer);
const result = new Int32Array(4);
const shared = new SipHash();

export const sipHash64Into: HashInto = (bytes, start, end, out, at) => {
	shared.reset();
	shared.update(bytes, start, end);
	shared.finish64(out, at);
};

export const sipHash128Into: HashInto = (bytes, start, end, out, at) => {
	shared.reset();
	shared.update(bytes, start, end);
	shared.finish128(out, at);
};

export const sipHash64 = toBigInt64(sipHash64Into);
/** The first 8 bytes of the hash are the low half. */
export const sipHash128 = toBigInt128(sipHash128Into);

/** Makes the 128-bit hash with a key of two 64-bit numbers. */
export function sipHash128Keyed(key0: bigint, key1: bigint, bytes: Uint8Array): bigint {
	shared.reset(key0, key1);
	shared.update(bytes);
	return shared.get128();
}
