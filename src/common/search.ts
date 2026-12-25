import { toLowerCode, toUpperCode } from "./unicode-case.ts";
import { promisedLength, readUtf8, writeUtf8 } from "./utf8.ts";

/** Finds one sequence of bytes in others. */
export class Finder {
	readonly needle: Uint8Array;
	/** How far to go on if a byte stands where the needle would end. */
	readonly #skips: Uint32Array;
	/** Maps bytes to those that they are compared as, or undefined if every byte stands for itself. */
	readonly #fold: Uint8Array | undefined;

	/** `fold` maps bytes to those that they are compared as, for instance capital letters to small ones. */
	constructor(needle: Uint8Array, fold?: Uint8Array) {
		this.needle = fold ? needle.map((byte) => fold[byte]!) : needle;
		this.#fold = fold;
		const { length } = needle;
		this.#skips = new Uint32Array(256).fill(length);
		for (let i = 0; i < length - 1; i++) this.#skips[this.needle[i]!] = length - 1 - i;
		if (fold) this.#skips = this.#skips.map((_, byte, skips) => skips[fold[byte]!]!);
	}

	/** The first place in `chars[from, end)` where the needle begins, or -1. */
	find(chars: Uint8Array, from: number, end: number): number {
		const { needle } = this;
		const { length } = needle;
		if (length === 0) return from;
		if (this.#fold) return this.#findFolded(chars, from, end, this.#fold);
		const last = needle[length - 1]!;
		if (length === 1) return findByte(chars, last, from, end);
		const skips = this.#skips;
		let at = from + length - 1;
		while (at < end) {
			const byte = chars[at]!;
			if (byte === last) {
				let i = length - 2;
				let k = at - 1;
				while (i >= 0 && chars[k] === needle[i]) {
					i--;
					k--;
				}
				if (i < 0) return at - length + 1;
			}
			at += skips[byte]!;
		}
		return -1;
	}

	#findFolded(chars: Uint8Array, from: number, end: number, fold: Uint8Array): number {
		const { needle } = this;
		const { length } = needle;
		const last = needle[length - 1]!;
		const skips = this.#skips;
		let at = from + length - 1;
		while (at < end) {
			const byte = chars[at]!;
			if (fold[byte] === last) {
				let i = length - 2;
				let k = at - 1;
				while (i >= 0 && fold[chars[k]!] === needle[i]) {
					i--;
					k--;
				}
				if (i < 0) return at - length + 1;
			}
			at += skips[byte]!;
		}
		return -1;
	}
}

/** The first place of a byte in `chars[from, end)`, or -1. */
export function findByte(chars: Uint8Array, byte: number, from: number, end: number): number {
	// Long searches are worth the price of a view.
	const near = Math.min(from + 64, end);
	for (let at = from; at < near; at++) if (chars[at] === byte) return at;
	if (near === end) return -1;
	const found = (end === chars.length ? chars : chars.subarray(0, end)).indexOf(byte, near);
	return found;
}

/** Capital ASCII letters as small ones, all other bytes as they are. */
export const smallAscii = Uint8Array.from({ length: 256 }, (_, byte) => (byte >= 65 && byte <= 90 ? byte + 32 : byte));

/** Finds UTF-8 text in other text without regard to case. A needle that is not UTF-8 is never found, and neither is anything in broken characters. */
export class CaselessFinder {
	readonly isByRow = true;
	/** The characters of the needle as small letters, or undefined if they are broken. */
	readonly #codes: readonly number[] | undefined;
	readonly #small: number = 0;
	readonly #capital: number = 0;
	/** Does the same if the needle and all that could match it are ASCII. */
	readonly #plain: Finder | undefined;

	constructor(needle: Uint8Array) {
		const codes: number[] = [];
		for (let at = 0; at < needle.length; at += promisedLength(needle[at]!)) {
			const code = readUtf8(needle, at, needle.length);
			if (code < 0) return;
			codes.push(toLowerCode(code));
		}
		this.#codes = codes;
		if (codes.length === 0) return;
		const first = readUtf8(needle, 0, needle.length);
		this.#small = firstByte(toLowerCode(first));
		this.#capital = firstByte(toUpperCode(first));
		// There are other capital letters for `i` and `k`, with a dot and for kelvin.
		if (codes.every((code, i) => code < 0x80 && (i === 0 || (code !== 105 && code !== 107)))) this.#plain = new Finder(needle, smallAscii);
	}

	/** The first place in `chars[from, end)` where the needle begins, or -1. */
	find(chars: Uint8Array, from: number, end: number): number {
		if (!this.#codes) return -1;
		if (this.#codes.length === 0) return from;
		if (this.#plain) {
			let at = this.#plain.find(chars, from, end);
			while (at > from && chars[at - 1]! >= 0x80 && !isCharacterStart(chars, from, at)) at = this.#plain.find(chars, at + 1, end);
			return at;
		}
		for (let at = from; at < end; ) {
			const byte = chars[at]!;
			const isCandidate = byte === this.#small || byte === this.#capital;
			if (isCandidate && this.#matches(this.#codes, chars, at, end)) return at;
			at += promisedLength(byte);
		}
		return -1;
	}

	#matches(codes: readonly number[], chars: Uint8Array, start: number, end: number): boolean {
		let at = start;
		for (const code of codes) {
			if (at >= end) return false;
			const byte = chars[at]!;
			const other = byte < 0x80 ? byte : readUtf8(chars, at, end);
			if (other < 0 || toLowerCode(other) !== code) return false;
			at += promisedLength(byte);
		}
		return true;
	}
}

/** False if a character that is cut off before `at` takes the byte there for a part of itself. */
function isCharacterStart(chars: Uint8Array, from: number, at: number): boolean {
	let start = at - 1;
	while (start > from && chars[start - 1]! >= 0x80) start--;
	while (start < at) start += promisedLength(chars[start]!);
	return start === at;
}

const firstByte = (code: number): number => {
	const bytes = new Uint8Array(4);
	writeUtf8(bytes, 0, code);
	return bytes[0]!;
};
