/**
 * Hashes that are alike for texts that are alike. A text is cut into pieces that overlap, of some characters (n-grams) or of some words
 * (shingles), and each piece has a hash of 32 bits.
 */
import { hash128to64 } from "./city.ts";
import { crc32cUpdate } from "./crc.ts";
import { give, high } from "./words.ts";

export interface ShingleOptions {
	/** Pieces are words and not characters. */
	readonly words: boolean;
	/** A character may be more than one byte; only matters for n-grams. */
	readonly utf8: boolean;
	readonly anyCase: boolean;
	/** Number of characters or words in a piece. */
	readonly size: number;
}

/** Shorter words are left out. */
const MIN_WORD = 4;

let folded = new Uint8Array(256);

/** The text for the hash: the same bytes, or with the bit set that makes letters small. Places in it are less by `start`. */
function fold(bytes: Uint8Array, start: number, end: number, anyCase: boolean): Uint8Array {
	if (!anyCase) return bytes.subarray(start, end);
	const size = end - start;
	if (folded.length < size) folded = new Uint8Array(2 * size);
	for (let i = 0; i < size; i++) folded[i] = bytes[start + i]! | 0x20;
	return folded;
}

function characterSize(first: number): number {
	return first < 0xc0 || first >= 0xf8 ? 1 : first < 0xe0 ? 2 : first < 0xf0 ? 3 : 4;
}

/** All bytes but signs of ASCII belong to words. */
function inWord(byte: number): boolean {
	return byte >= 0x80 || (byte >= 0x30 && byte <= 0x39) || ((byte | 0x20) >= 0x61 && (byte | 0x20) <= 0x7a);
}

/** Calls `visit` with the hash and the place of each piece. */
function eachPiece(
	bytes: Uint8Array,
	start: number,
	end: number,
	options: ShingleOptions,
	visit: (hash: number, start: number, end: number) => void,
): void {
	const text = fold(bytes, start, end, options.anyCase);
	const length = end - start;
	if (options.words) {
		eachWords(bytes, text, start, end, options.size, visit);
		return;
	}
	const { utf8, size } = options;
	const next = (at: number, limit: number): number => Math.min(at + (utf8 ? characterSize(bytes[start + at]!) : 1), limit);
	let first = 0;
	let last = 0;
	for (let i = 0; i < size; i++) {
		// Texts that are shorter than a piece are one piece. A text of just one piece of UTF-8 has none.
		if (last >= length) {
			visit(crc32cUpdate(-1, text, 0, length) >>> 0, start, end);
			return;
		}
		last = next(last, length);
	}
	if (!utf8) visit(crc32cUpdate(-1, text, 0, last) >>> 0, start, start + last);
	while (last < length) {
		first = next(first, last);
		last = next(last, length);
		visit(crc32cUpdate(-1, text, first, last) >>> 0, start + first, start + last);
	}
}

function eachWords(
	bytes: Uint8Array,
	text: Uint8Array,
	start: number,
	end: number,
	size: number,
	visit: (hash: number, start: number, end: number) => void,
): void {
	/** Starts and ends of the last words. */
	const starts: number[] = [];
	const ends: number[] = [];
	let p = start;
	const readWord = (): boolean => {
		while (p < end) {
			while (p < end && !inWord(bytes[p]!)) p++;
			const first = p;
			while (p < end && inWord(bytes[p]!)) p++;
			if (p - first < MIN_WORD) continue;
			starts.push(first);
			ends.push(p);
			return true;
		}
		return false;
	};
	const visitWords = (): void => {
		let hash = -1;
		for (let i = 0; i < starts.length; i++) hash = crc32cUpdate(hash, text, starts[i]! - start, ends[i]! - start);
		visit(hash >>> 0, starts[0]!, ends[ends.length - 1]!);
	};
	while (starts.length < size && readWord());
	if (starts.length === 0) return;
	visitWords();
	while (readWord()) {
		if (starts.length > size) {
			starts.shift();
			ends.shift();
		}
		visitWords();
	}
}

const votes = new Int32Array(32);

/** Each bit is set if it is set in more than half of the hashes of the pieces. Gives the low word and leaves the other in `high`. */
export function simHash(bytes: Uint8Array, start: number, end: number, options: ShingleOptions): number {
	if (!options.words && end === start) return give(-1, -1);
	votes.fill(0);
	eachPiece(bytes, start, end, options, (hash) => {
		for (let i = 0; i < 32; i++) votes[i]! += ((hash >>> i) & 1) * 2 - 1;
	});
	let result = 0;
	for (let i = 0; i < 32; i++) if (votes[i]! > 0) result |= 1 << i;
	return give(result, 0);
}

/** The pieces with the least hashes, or the ones with the greatest. */
interface Extremes {
	/** In the order in which they are put together: the least ones from the greatest down, the greatest ones from the least up. */
	readonly hashes: number[];
	readonly starts: number[];
	readonly ends: number[];
}

/** Keeps the first `limit` of the pieces in the order `sign * hash`. Of pieces with the same hash the first one stays. */
function keep(extremes: Extremes, sign: number, limit: number, hash: number, start: number, end: number): void {
	const { hashes, starts, ends } = extremes;
	if (hashes.length === limit && sign * hash > sign * hashes[0]!) return;
	let at = 0;
	while (at < hashes.length && sign * hashes[at]! > sign * hash) at++;
	if (hashes[at] === hash) return;
	hashes.splice(at, 0, hash);
	starts.splice(at, 0, start);
	ends.splice(at, 0, end);
	if (hashes.length <= limit) return;
	hashes.shift();
	starts.shift();
	ends.shift();
}

export interface MinHash {
	readonly least: Extremes;
	readonly greatest: Extremes;
}

/** Finds the `count` pieces with the least and with the greatest hashes. */
export function minHash(bytes: Uint8Array, start: number, end: number, options: ShingleOptions, count: number): MinHash {
	const least: Extremes = { hashes: [], starts: [], ends: [] };
	const greatest: Extremes = { hashes: [], starts: [], ends: [] };
	eachPiece(bytes, start, end, options, (hash, from, to) => {
		keep(least, 1, count, hash, from, to);
		keep(greatest, -1, count, hash, from, to);
	});
	return { least, greatest };
}

/** One hash for the pieces. `empty` says that the text had no bytes and was still taken as a piece. */
export function joinHashes({ hashes }: Extremes, empty: boolean): number {
	let low = 0;
	let top = 0;
	for (const hash of hashes) {
		low = hash128to64(low, top, hash | 0, empty ? -1 : 0);
		top = high;
	}
	return give(low, top);
}
