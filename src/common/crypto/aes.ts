/** The block cipher AES for keys of 16, 24 and 32 bytes. Blocks are four big-endian words. */

const SBOX = new Uint8Array(256);
const INVERSE_SBOX = new Uint8Array(256);
/** For each byte of a word, what SubBytes, ShiftRows and MixColumns together make of it. */
const forward = [new Int32Array(256), new Int32Array(256), new Int32Array(256), new Int32Array(256)] as const;
const backward = [new Int32Array(256), new Int32Array(256), new Int32Array(256), new Int32Array(256)] as const;

/** Twice a number in the field of 256 elements. */
const double = (value: number): number => ((value << 1) ^ (value & 0x80 ? 0x11b : 0)) & 0xff;

{
	// 3 generates all elements but 0, so with `p` go its powers and with `q` their inverses.
	let p = 1;
	let q = 1;
	const setByte = (at: number, value: number): void => {
		SBOX[at] = value;
		INVERSE_SBOX[value] = at;
	};
	do {
		p ^= double(p);
		q ^= q << 1;
		q ^= q << 2;
		q ^= q << 4;
		q &= 0xff;
		if (q & 0x80) q ^= 0x09;
		const wide = q * 0x101;
		setByte(p, (q ^ (wide >> 7) ^ (wide >> 6) ^ (wide >> 5) ^ (wide >> 4) ^ 0x63) & 0xff);
	} while (p !== 1);
	setByte(0, 0x63);
	for (let i = 0; i < 256; i++) {
		const s = SBOX[i]!;
		const s2 = double(s);
		const on = (s2 << 24) | (s << 16) | (s << 8) | (s2 ^ s);
		const t = INVERSE_SBOX[i]!;
		const t2 = double(t);
		const t4 = double(t2);
		const t8 = double(t4);
		const back = ((t8 ^ t4 ^ t2) << 24) | ((t8 ^ t) << 16) | ((t8 ^ t4 ^ t) << 8) | (t8 ^ t2 ^ t);
		for (let k = 0; k < 4; k++) {
			const shift = 8 * k;
			forward[k]![i] = shift === 0 ? on : (on >>> shift) | (on << (32 - shift));
			backward[k]![i] = shift === 0 ? back : (back >>> shift) | (back << (32 - shift));
		}
	}
}

const [F0, F1, F2, F3] = forward;
const [B0, B1, B2, B3] = backward;

function subWord(word: number): number {
	return (SBOX[word >>> 24]! << 24) | (SBOX[(word >>> 16) & 255]! << 16) | (SBOX[(word >>> 8) & 255]! << 8) | SBOX[word & 255]!;
}

export class Aes {
	readonly #keys: Int32Array;
	#backKeys: Int32Array | undefined;

	constructor(key: Uint8Array) {
		const size = key.length >> 2;
		const count = 4 * (size + 7);
		const keys = new Int32Array(count);
		for (let i = 0; i < size; i++) keys[i] = readWord(key, 4 * i);
		let round = 1;
		for (let i = size; i < count; i++) {
			let word = keys[i - 1]!;
			if (i % size === 0) {
				word = subWord((word << 8) | (word >>> 24)) ^ (round << 24);
				round = double(round);
			} else if (size === 8 && i % 8 === 4) word = subWord(word);
			keys[i] = keys[i - size]! ^ word;
		}
		this.#keys = keys;
	}

	/** Encrypts the block in the four words. */
	encrypt(block: Int32Array): void {
		const keys = this.#keys;
		const last = keys.length - 4;
		let a = block[0]! ^ keys[0]!;
		let b = block[1]! ^ keys[1]!;
		let c = block[2]! ^ keys[2]!;
		let d = block[3]! ^ keys[3]!;
		for (let k = 4; k < last; k += 4) {
			const e = F0[a >>> 24]! ^ F1[(b >>> 16) & 255]! ^ F2[(c >>> 8) & 255]! ^ F3[d & 255]! ^ keys[k]!;
			const f = F0[b >>> 24]! ^ F1[(c >>> 16) & 255]! ^ F2[(d >>> 8) & 255]! ^ F3[a & 255]! ^ keys[k + 1]!;
			const g = F0[c >>> 24]! ^ F1[(d >>> 16) & 255]! ^ F2[(a >>> 8) & 255]! ^ F3[b & 255]! ^ keys[k + 2]!;
			d = F0[d >>> 24]! ^ F1[(a >>> 16) & 255]! ^ F2[(b >>> 8) & 255]! ^ F3[c & 255]! ^ keys[k + 3]!;
			a = e;
			b = f;
			c = g;
		}
		block[0] = joinBytes(SBOX, a, b, c, d) ^ keys[last]!;
		block[1] = joinBytes(SBOX, b, c, d, a) ^ keys[last + 1]!;
		block[2] = joinBytes(SBOX, c, d, a, b) ^ keys[last + 2]!;
		block[3] = joinBytes(SBOX, d, a, b, c) ^ keys[last + 3]!;
	}

	/** Decrypts the block in the four words. */
	decrypt(block: Int32Array): void {
		this.#backKeys ??= backKeysOf(this.#keys);
		const keys = this.#backKeys;
		const last = keys.length - 4;
		let a = block[0]! ^ keys[0]!;
		let b = block[1]! ^ keys[1]!;
		let c = block[2]! ^ keys[2]!;
		let d = block[3]! ^ keys[3]!;
		for (let k = 4; k < last; k += 4) {
			const e = B0[a >>> 24]! ^ B1[(d >>> 16) & 255]! ^ B2[(c >>> 8) & 255]! ^ B3[b & 255]! ^ keys[k]!;
			const f = B0[b >>> 24]! ^ B1[(a >>> 16) & 255]! ^ B2[(d >>> 8) & 255]! ^ B3[c & 255]! ^ keys[k + 1]!;
			const g = B0[c >>> 24]! ^ B1[(b >>> 16) & 255]! ^ B2[(a >>> 8) & 255]! ^ B3[d & 255]! ^ keys[k + 2]!;
			d = B0[d >>> 24]! ^ B1[(c >>> 16) & 255]! ^ B2[(b >>> 8) & 255]! ^ B3[a & 255]! ^ keys[k + 3]!;
			a = e;
			b = f;
			c = g;
		}
		block[0] = joinBytes(INVERSE_SBOX, a, d, c, b) ^ keys[last]!;
		block[1] = joinBytes(INVERSE_SBOX, b, a, d, c) ^ keys[last + 1]!;
		block[2] = joinBytes(INVERSE_SBOX, c, b, a, d) ^ keys[last + 2]!;
		block[3] = joinBytes(INVERSE_SBOX, d, c, b, a) ^ keys[last + 3]!;
	}
}

/** One byte of each word through a table. */
function joinBytes(table: Uint8Array, a: number, b: number, c: number, d: number): number {
	return (table[a >>> 24]! << 24) | (table[(b >>> 16) & 255]! << 16) | (table[(c >>> 8) & 255]! << 8) | table[d & 255]!;
}

/** The keys in the order in which decryption uses them, ready for its tables. */
function backKeysOf(keys: Int32Array): Int32Array {
	const last = keys.length - 4;
	const back = new Int32Array(keys.length);
	for (let k = 0; k <= last; k += 4) {
		for (let i = 0; i < 4; i++) {
			const word = keys[last - k + i]!;
			back[k + i] =
				k === 0 || k === last
					? word
					: B0[SBOX[word >>> 24]!]! ^ B1[SBOX[(word >>> 16) & 255]!]! ^ B2[SBOX[(word >>> 8) & 255]!]! ^ B3[SBOX[word & 255]!]!;
		}
	}
	return back;
}

export function readWord(bytes: Uint8Array, at: number): number {
	return (bytes[at]! << 24) | (bytes[at + 1]! << 16) | (bytes[at + 2]! << 8) | bytes[at + 3]!;
}

export function writeWord(bytes: Uint8Array, at: number, word: number): void {
	bytes[at] = word >>> 24;
	bytes[at + 1] = word >>> 16;
	bytes[at + 2] = word >>> 8;
	bytes[at + 3] = word;
}

/** Reads a block; bytes behind `end` are zeros. */
export function readBlock(bytes: Uint8Array, at: number, end: number, block: Int32Array): void {
	if (at + 16 <= end) for (let i = 0; i < 4; i++) block[i] = readWord(bytes, at + 4 * i);
	else {
		block.fill(0);
		for (let i = 0; at + i < end; i++) block[i >> 2]! |= bytes[at + i]! << (24 - 8 * (i & 3));
	}
}

export function writeBlock(bytes: Uint8Array, at: number, block: Int32Array): void {
	for (let i = 0; i < 4; i++) writeWord(bytes, at + 4 * i, block[i]!);
}

let lastKey: Uint8Array | undefined;
let lastAes: Aes | undefined;

/** The cipher for a key. The last one is kept, since a column is mostly encrypted with one key. */
export function aesOf(key: Uint8Array): Aes {
	if (!lastAes || lastKey!.length !== key.length || lastKey!.some((byte, i) => byte !== key[i])) {
		lastAes = new Aes(key);
		lastKey = Uint8Array.from(key);
	}
	return lastAes;
}
