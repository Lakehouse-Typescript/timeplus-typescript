import type { StringBuilder } from "../../columns/index.ts";
import { viewOf } from "../../common/hash/index.ts";
import { crcOfWords4, crcOfWords6 } from "./hashes.ts";
import { BytesMap, NumberMap, WordsMap } from "./maps.ts";

/** The bytes `[start, end)` of a key, at most 24, as words filled up with zeros. */
const key = new Int32Array(6);

/** Puts 9 to 24 bytes into {@link key}: into four words if they are not more than 16, or else into six. */
function takeWords(bytes: Uint8Array, start: number, end: number): void {
	const view = viewOf(bytes);
	key[0] = view.getInt32(start, true);
	key[1] = view.getInt32(start + 4, true);
	let at = 2;
	if (end - start > 16) {
		key[2] = view.getInt32(start + 8, true);
		key[3] = view.getInt32(start + 12, true);
		at = 4;
	}
	// The last eight bytes, some of which have been taken before, so that nothing behind the key is read.
	const low = view.getInt32(end - 8, true);
	const high = view.getInt32(end - 4, true);
	const taken = 8 * (4 * at + 8 - (end - start));
	if (taken === 0) {
		key[at] = low;
		key[at + 1] = high;
	} else if (taken < 32) {
		key[at] = (low >>> taken) | (high << (32 - taken));
		key[at + 1] = high >>> taken;
	} else {
		key[at] = high >>> (taken - 32);
		key[at + 1] = 0;
	}
}

/** The first four or the other bytes of a key of up to 8. */
function shortWord(bytes: Uint8Array, start: number, end: number): number {
	let word = 0;
	for (let i = start, shift = 0; i < end; i++, shift += 8) word |= bytes[i]! << shift;
	return word;
}

/**
 * The table for one key that is a string. Strings of up to 24 bytes are kept as numbers in one of three tables; longer ones, and those
 * that end with a zero byte, are in a table of their own.
 */
export class StringMap {
	#empty = -1;
	readonly #to8 = new NumberMap("smooth");
	readonly #to16 = new WordsMap(4, crcOfWords4, "smooth");
	readonly #to24 = new WordsMap(6, crcOfWords6, "smooth");
	readonly #long: BytesMap;

	/** The key of each group. Who adds a key to the map has to append it here. */
	constructor(keys: StringBuilder) {
		this.#long = new BytesMap(keys, "smooth");
	}

	get size(): number {
		return (this.#empty < 0 ? 0 : 1) + this.#to8.size + this.#to16.size + this.#to24.size + this.#long.size;
	}

	get byteSize(): number {
		return this.#to8.byteSize + this.#to16.byteSize + this.#to24.byteSize + this.#long.byteSize;
	}

	/** The group of bytes `[start, end)`. New ones get the group `next`. */
	add(bytes: Uint8Array, start: number, end: number, next: number): number {
		const size = end - start;
		if (size === 0) {
			if (this.#empty < 0) this.#empty = next;
			return this.#empty;
		}
		if (size > 24 || bytes[end - 1] === 0) return this.#long.add(bytes, start, end, next);
		if (size <= 8) {
			const middle = Math.min(start + 4, end);
			return this.#to8.add(shortWord(bytes, start, middle), shortWord(bytes, middle, end), next);
		}
		takeWords(bytes, start, end);
		return (size <= 16 ? this.#to16 : this.#to24).add(key, 0, next);
	}

	/** The group of bytes `[start, end)`, or -1. */
	find(bytes: Uint8Array, start: number, end: number): number {
		const size = end - start;
		if (size === 0) return this.#empty;
		if (size > 24 || bytes[end - 1] === 0) return this.#long.find(bytes, start, end);
		if (size <= 8) {
			const middle = Math.min(start + 4, end);
			return this.#to8.find(shortWord(bytes, start, middle), shortWord(bytes, middle, end));
		}
		takeWords(bytes, start, end);
		return (size <= 16 ? this.#to16 : this.#to24).find(key, 0);
	}

	order(out: Uint32Array, at: number): number {
		if (this.#empty >= 0) out[at++] = this.#empty;
		for (const map of [this.#to8, this.#to16, this.#to24, this.#long]) at = map.order(out, at);
		return at;
	}
}
