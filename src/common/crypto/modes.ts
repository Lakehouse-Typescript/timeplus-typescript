/** Encryption of whole texts with AES, as OpenSSL does it for the modes without a tag. */
import { nodeModule } from "../node.ts";
import { Aes, readBlock, readWord, writeBlock, writeWord } from "./aes.ts";

export type AesMode = "ecb" | "cbc" | "cfb" | "cfb1" | "cfb8" | "ofb" | "ctr";

/** Below this size the call into Node.js costs more than it saves. */
const WORTH_A_CALL = 2048;
const BLOCK = 16;

/**
 * Encrypts a text. `iv` has 16 bytes; without it these are zeros. The modes `ecb` and `cbc` fill up the last block, with bytes that say how many
 * there are; the output of the others is as long as the text.
 */
export function aesEncrypt(mode: AesMode, key: Uint8Array, text: Uint8Array, iv: Uint8Array = new Uint8Array(BLOCK)): Uint8Array {
	const crypto = text.length >= WORTH_A_CALL ? nodeModule("node:crypto") : undefined;
	if (crypto) {
		const cipher = crypto.createCipheriv(`aes-${key.length * 8}-${mode}`, key, mode === "ecb" ? null : iv);
		return concat(cipher.update(text), cipher.final());
	}
	if (mode !== "ecb" && mode !== "cbc") return streamCipher(mode, new Aes(key), text, iv, true);
	const aes = new Aes(key);
	const filled = BLOCK - (text.length % BLOCK);
	const out = new Uint8Array(text.length + filled).fill(filled);
	out.set(text);
	const block = new Int32Array(4);
	const before = new Int32Array(4);
	if (mode === "cbc") readBlock(iv, 0, BLOCK, before);
	for (let at = 0; at < out.length; at += BLOCK) {
		readBlock(out, at, out.length, block);
		if (mode === "cbc") for (let i = 0; i < 4; i++) block[i]! ^= before[i]!;
		aes.encrypt(block);
		writeBlock(out, at, block);
		if (mode === "cbc") before.set(block);
	}
	return out;
}

/** Why a text cannot be decrypted. */
export type DecryptFailure = "wrong final block length" | "bad decrypt";

export function aesDecrypt(
	mode: AesMode,
	key: Uint8Array,
	data: Uint8Array,
	iv: Uint8Array = new Uint8Array(BLOCK),
): Uint8Array | DecryptFailure {
	const padded = mode === "ecb" || mode === "cbc";
	if (padded && (data.length === 0 || data.length % BLOCK !== 0)) return "wrong final block length";
	const crypto = data.length >= WORTH_A_CALL ? nodeModule("node:crypto") : undefined;
	let out: Uint8Array;
	if (crypto) {
		const cipher = crypto.createDecipheriv(`aes-${key.length * 8}-${mode}`, key, mode === "ecb" ? null : iv);
		cipher.setAutoPadding(false);
		out = concat(cipher.update(data), cipher.final());
	} else if (!padded) out = streamCipher(mode, new Aes(key), data, iv, false);
	else {
		const aes = new Aes(key);
		out = new Uint8Array(data.length);
		const block = new Int32Array(4);
		for (let at = 0; at < data.length; at += BLOCK) {
			readBlock(data, at, data.length, block);
			aes.decrypt(block);
			if (mode === "cbc") {
				const [before, from] = at === 0 ? [iv, 0] : [data, at - BLOCK];
				for (let i = 0; i < 4; i++) block[i]! ^= readWord(before, from + 4 * i);
			}
			writeBlock(out, at, block);
		}
	}
	if (!padded) return out;
	const filled = out[out.length - 1]!;
	if (filled === 0 || filled > BLOCK) return "bad decrypt";
	for (let i = out.length - filled; i < out.length; i++) if (out[i] !== filled) return "bad decrypt";
	return out.subarray(0, out.length - filled);
}

function concat(first: Uint8Array, second: Uint8Array): Uint8Array {
	const out = new Uint8Array(first.length + second.length);
	out.set(first);
	out.set(second, first.length);
	return out;
}

/** The modes that make a stream of bytes to combine with the text. */
function streamCipher(
	mode: "cfb" | "cfb1" | "cfb8" | "ofb" | "ctr",
	aes: Aes,
	data: Uint8Array,
	iv: Uint8Array,
	encrypts: boolean,
): Uint8Array {
	const out = new Uint8Array(data.length);
	const state = new Int32Array(4);
	readBlock(iv, 0, BLOCK, state);
	const size = data.length;
	if (mode === "ctr") {
		combineWithCounters(aes, state, data, out, countUp);
		return out;
	}
	if (mode === "cfb" || mode === "ofb") {
		const encrypted = mode === "ofb" ? undefined : encrypts ? out : data;
		for (let at = 0; at < size; at += BLOCK) {
			aes.encrypt(state);
			combine(data, at, state, out);
			if (encrypted) readBlock(encrypted, at, size, state);
		}
		return out;
	}
	const stream = new Int32Array(4);
	const shift = (count: number, value: number): void => {
		for (let i = 0; i < 3; i++) state[i] = (state[i]! << count) | (state[i + 1]! >>> (32 - count));
		state[3] = (state[3]! << count) | value;
	};
	for (let at = 0; at < size; at++) {
		const byte = data[at]!;
		if (mode === "cfb8") {
			stream.set(state);
			aes.encrypt(stream);
			out[at] = byte ^ (stream[0]! >>> 24);
			shift(8, encrypts ? out[at]! : byte);
			continue;
		}
		let made = 0;
		for (let bit = 7; bit >= 0; bit--) {
			stream.set(state);
			aes.encrypt(stream);
			const from = (byte >> bit) & 1;
			const to = from ^ (stream[0]! >>> 31);
			made |= to << bit;
			shift(1, encrypts ? to : from);
		}
		out[at] = made;
	}
	return out;
}

/** Writes the bytes from `at` on, at most a block of them, combined with a block. */
function combine(data: Uint8Array, at: number, block: Int32Array, out: Uint8Array): void {
	if (at + BLOCK <= data.length) for (let i = 0; i < 4; i++) writeWord(out, at + 4 * i, readWord(data, at + 4 * i) ^ block[i]!);
	else for (let i = 0; at + i < data.length; i++) out[at + i] = data[at + i]! ^ (block[i >> 2]! >>> (24 - 8 * (i & 3)));
}

/** Combines a text with the encrypted values of a counter. `next` counts up. */
export function combineWithCounters(
	aes: Aes,
	counter: Int32Array,
	data: Uint8Array,
	out: Uint8Array,
	next: (counter: Int32Array) => void,
): void {
	const block = new Int32Array(4);
	for (let at = 0; at < data.length; at += BLOCK) {
		block.set(counter);
		aes.encrypt(block);
		combine(data, at, block, out);
		next(counter);
	}
}

/** Adds one to a number of 128 bits. */
function countUp(counter: Int32Array): void {
	for (let i = 3; i >= 0; i--) {
		counter[i] = counter[i]! + 1;
		if (counter[i] !== 0) return;
	}
}
