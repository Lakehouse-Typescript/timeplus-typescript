/** AES in the modes GCM and GCM-SIV, which put a tag of 16 bytes behind the text to notice changes. */
import { nodeModule } from "../node.ts";
import { Aes, aesOf, readBlock, readWord, writeBlock, writeWord } from "./aes.ts";
import { combineWithCounters } from "./modes.ts";

export const TAG_SIZE = 16;
const BLOCK = 16;
/** Below this size the call into Node.js costs more than it saves. */
const WORTH_A_CALL = 1024;

/** What the 8 bits that fall out of a shifted number add at its top. */
const REDUCTION = new Int32Array(256);
for (let i = 0; i < 256; i++) for (let bit = 0; bit < 8; bit++) if (i & (1 << bit)) REDUCTION[i]! ^= 0xe1000000 >>> (7 - bit);

/** Multiplies a number of the field by x. */
function timesX(n: Int32Array, at: number, out: Int32Array, to: number): void {
	const carry = n[at + 3]! & 1;
	out[to + 3] = (n[at + 3]! >>> 1) | (n[at + 2]! << 31);
	out[to + 2] = (n[at + 2]! >>> 1) | (n[at + 1]! << 31);
	out[to + 1] = (n[at + 1]! >>> 1) | (n[at]! << 31);
	out[to] = (n[at]! >>> 1) ^ (carry ? 0xe1000000 : 0);
}

/** The value of a polynomial over the field of 2^128 elements at one point. The blocks of the data are the coefficients. */
class FieldHash {
	/** Products of the point with all bytes. */
	readonly #products = new Int32Array(4 * 256);
	readonly value = new Int32Array(4);

	constructor(point: Int32Array) {
		const products = this.#products;
		products.set(point, 4 * 128);
		for (let i = 64; i > 0; i >>= 1) timesX(products, 8 * i, products, 4 * i);
		for (let i = 2; i < 256; i <<= 1) {
			for (let k = 1; k < i; k++) for (let w = 0; w < 4; w++) products[4 * (i + k) + w] = products[4 * i + w]! ^ products[4 * k + w]!;
		}
	}

	addWords(a: number, b: number, c: number, d: number): void {
		const products = this.#products;
		const { value } = this;
		value[0]! ^= a;
		value[1]! ^= b;
		value[2]! ^= c;
		value[3]! ^= d;
		a = 0;
		b = 0;
		c = 0;
		d = 0;
		for (let w = 3; w >= 0; w--) {
			let word = value[w]!;
			for (let i = 0; i < 4; i++) {
				const at = (word & 255) << 2;
				word >>>= 8;
				const out = d & 255;
				d = ((d >>> 8) | (c << 24)) ^ products[at + 3]!;
				c = ((c >>> 8) | (b << 24)) ^ products[at + 2]!;
				b = ((b >>> 8) | (a << 24)) ^ products[at + 1]!;
				a = (a >>> 8) ^ REDUCTION[out]! ^ products[at]!;
			}
		}
		value[0] = a;
		value[1] = b;
		value[2] = c;
		value[3] = d;
	}
}

/** The bytes of a word the other way round. */
function swap(word: number): number {
	return (word << 24) | ((word & 0xff00) << 8) | ((word >>> 8) & 0xff00) | (word >>> 24);
}

/** Adds whole blocks, the last one filled up with zeros. For GCM-SIV all 16 bytes of a block come the other way round. */
function addBytes(hash: FieldHash, bytes: Uint8Array, end: number, reversed: boolean): void {
	const block = new Int32Array(4);
	for (let at = 0; at < end; at += BLOCK) {
		readBlock(bytes, at, end, block);
		if (reversed) hash.addWords(swap(block[3]!), swap(block[2]!), swap(block[1]!), swap(block[0]!));
		else hash.addWords(block[0]!, block[1]!, block[2]!, block[3]!);
	}
}

/** The last block: the sizes in bits. */
function addSizes(hash: FieldHash, extra: number, size: number): void {
	hash.addWords(Math.floor(extra / 2 ** 29), extra << 3, Math.floor(size / 2 ** 29), size << 3);
}

function sameTag(a: Uint8Array, b: Uint8Array, at: number): boolean {
	let different = 0;
	for (let i = 0; i < TAG_SIZE; i++) different |= a[i]! ^ b[at + i]!;
	return different === 0;
}

const NO_BYTES = new Uint8Array(0);

/** Only the last word counts. */
function countUp(counter: Int32Array): void {
	counter[3] = counter[3]! + 1;
}

interface Gcm {
	/** The text combined with the key stream. */
	combine(data: Uint8Array): Uint8Array;
	tagOf(encrypted: Uint8Array, extra: Uint8Array): Uint8Array;
}

function startGcm(key: Uint8Array, iv: Uint8Array): Gcm {
	const aes = aesOf(key);
	const point = new Int32Array(4);
	aes.encrypt(point);
	const hash = new FieldHash(point);
	const first = new Int32Array(4);
	if (iv.length === 12) {
		readBlock(iv, 0, 12, first);
		first[3] = 1;
	} else {
		addBytes(hash, iv, iv.length, false);
		addSizes(hash, 0, iv.length);
		first.set(hash.value);
	}
	return {
		combine(data) {
			const out = new Uint8Array(data.length);
			const counter = first.slice();
			countUp(counter);
			combineWithCounters(aes, counter, data, out, countUp);
			return out;
		},
		tagOf(encrypted, extra) {
			hash.value.fill(0);
			addBytes(hash, extra, extra.length, false);
			addBytes(hash, encrypted, encrypted.length, false);
			addSizes(hash, extra.length, encrypted.length);
			const block = first.slice();
			aes.encrypt(block);
			for (let i = 0; i < 4; i++) block[i]! ^= hash.value[i]!;
			const tag = new Uint8Array(TAG_SIZE);
			writeBlock(tag, 0, block);
			return tag;
		},
	};
}

/** Encrypts a text and puts the tag behind it. `iv` can have any size but 0; `extra` is protected by the tag too. */
export function gcmEncrypt(key: Uint8Array, iv: Uint8Array, text: Uint8Array, extra: Uint8Array = NO_BYTES): Uint8Array {
	const out = new Uint8Array(text.length + TAG_SIZE);
	const crypto = text.length + extra.length >= WORTH_A_CALL ? nodeModule("node:crypto") : undefined;
	if (crypto) {
		const cipher = crypto.createCipheriv(`aes-${(key.length * 8) as 128}-gcm`, key, iv);
		if (extra.length > 0) cipher.setAAD(extra);
		out.set(cipher.update(text));
		cipher.final();
		out.set(cipher.getAuthTag(), text.length);
		return out;
	}
	const gcm = startGcm(key, iv);
	const encrypted = gcm.combine(text);
	out.set(encrypted);
	out.set(gcm.tagOf(encrypted, extra), text.length);
	return out;
}

/** Decrypts a text with its tag, or gives undefined if the tag does not fit. */
export function gcmDecrypt(key: Uint8Array, iv: Uint8Array, data: Uint8Array, extra: Uint8Array = NO_BYTES): Uint8Array | undefined {
	const size = data.length - TAG_SIZE;
	if (size < 0) return undefined;
	const encrypted = data.subarray(0, size);
	const crypto = size + extra.length >= WORTH_A_CALL ? nodeModule("node:crypto") : undefined;
	if (crypto) {
		const cipher = crypto.createDecipheriv(`aes-${(key.length * 8) as 128}-gcm`, key, iv, { authTagLength: TAG_SIZE });
		if (extra.length > 0) cipher.setAAD(extra);
		cipher.setAuthTag(data.subarray(size));
		const text = cipher.update(encrypted);
		try {
			cipher.final();
			return text;
		} catch {
			return undefined;
		}
	}
	const gcm = startGcm(key, iv);
	return sameTag(gcm.tagOf(encrypted, extra), data, size) ? gcm.combine(encrypted) : undefined;
}

/** Makes the two keys for one nonce of 12 bytes: one for the tag and one for the text (RFC 8452). */
function sivKeys(key: Uint8Array, nonce: Uint8Array): { point: Int32Array; textKey: Uint8Array } {
	const aes = aesOf(key);
	const keys = new Uint8Array(16 + key.length);
	const block = new Int32Array(4);
	for (let i = 0; i < keys.length / 8; i++) {
		block[0] = i << 24;
		for (let k = 0; k < 3; k++) block[k + 1] = readWord(nonce, 4 * k);
		aes.encrypt(block);
		writeWord(keys, 8 * i, block[0]!);
		writeWord(keys, 8 * i + 4, block[1]!);
	}
	// The field has its bits the other way round than that of GCM, which gives one factor of x.
	const point = Int32Array.from([12, 8, 4, 0], (at) => swap(readWord(keys, at)));
	timesX(point, 0, point, 0);
	return { point, textKey: keys.subarray(16) };
}

function sivTag(point: Int32Array, aes: Aes, nonce: Uint8Array, text: Uint8Array, size: number, extra: Uint8Array): Uint8Array {
	const hash = new FieldHash(point);
	addBytes(hash, extra, extra.length, true);
	addBytes(hash, text, size, true);
	hash.addWords(Math.floor(size / 2 ** 29), size << 3, Math.floor(extra.length / 2 ** 29), extra.length << 3);
	const block = Int32Array.from([3, 2, 1, 0], (i) => swap(hash.value[i]!));
	for (let i = 0; i < 3; i++) block[i]! ^= readWord(nonce, 4 * i);
	block[3]! &= 0xffffff7f;
	aes.encrypt(block);
	const tag = new Uint8Array(TAG_SIZE);
	writeBlock(tag, 0, block);
	return tag;
}

/** The counter of GCM-SIV is the first word, with its lowest byte first. */
function countUpFirst(counter: Int32Array): void {
	counter[0] = swap(swap(counter[0]!) + 1);
}

/** Combines `data` with the key stream that starts at a tag. */
function sivCombine(textKey: Uint8Array, aes: Aes, tag: Uint8Array, at: number, data: Uint8Array, out: Uint8Array): void {
	const counter = new Int32Array(4);
	readBlock(tag, at, at + TAG_SIZE, counter);
	counter[3]! |= 0x80;
	const crypto = data.length >= WORTH_A_CALL ? nodeModule("node:crypto") : undefined;
	if (!crypto) {
		combineWithCounters(aes, counter, data, out, countUpFirst);
		return;
	}
	// The key stream is made by encrypting all counters at once.
	const counters = new Int32Array(4 * Math.ceil(data.length / BLOCK));
	const first = swap(counter[0]!);
	for (let i = 0; i < counters.length; i += 4) {
		counters[i] = first + (i >> 2);
		for (let k = 1; k < 4; k++) counters[i + k] = swap(counter[k]!);
	}
	const cipher = crypto.createCipheriv(`aes-${textKey.length * 8}-ecb`, textKey, null);
	const stream = cipher.update(new Uint8Array(counters.buffer));
	for (let i = 0; i < data.length; i++) out[i] = data[i]! ^ stream[i]!;
}

/** Encrypts a text in the mode GCM-SIV and puts the tag behind it. The nonce has 12 bytes. */
export function gcmSivEncrypt(key: Uint8Array, nonce: Uint8Array, text: Uint8Array, extra: Uint8Array = NO_BYTES): Uint8Array {
	const { point, textKey } = sivKeys(key, nonce);
	const aes = new Aes(textKey);
	const tag = sivTag(point, aes, nonce, text, text.length, extra);
	const out = new Uint8Array(text.length + TAG_SIZE);
	sivCombine(textKey, aes, tag, 0, text, out);
	out.set(tag, text.length);
	return out;
}

/** Decrypts a text with its tag, or gives undefined if the tag does not fit. */
export function gcmSivDecrypt(key: Uint8Array, nonce: Uint8Array, data: Uint8Array, extra: Uint8Array = NO_BYTES): Uint8Array | undefined {
	const size = data.length - TAG_SIZE;
	if (size < 0) return undefined;
	const { point, textKey } = sivKeys(key, nonce);
	const aes = new Aes(textKey);
	const text = new Uint8Array(size);
	sivCombine(textKey, aes, data, size, data.subarray(0, size), text);
	return sameTag(sivTag(point, aes, nonce, text, size, extra), data, size) ? text : undefined;
}
