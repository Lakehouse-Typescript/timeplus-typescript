import type { ByteWriter } from "../../common/bytes.ts";
import { copyBytes } from "./values.ts";

/** Writes numbers and dictionaries as Parquet has them. */

/** Packs 8 numbers of `width` bits into `width` bytes. */
function packGroup(values: Int32Array, width: number, out: ByteWriter): void {
	const { bytes } = out;
	let p = out.length;
	if (width === 1) {
		let byte = 0;
		for (let i = 0; i < 8; i++) byte |= values[i]! << i;
		bytes[p] = byte;
	} else if (width === 8) for (let i = 0; i < 8; i++) bytes[p++] = values[i]!;
	else {
		let word = 0;
		let bits = 0;
		for (let i = 0; i < 8; i++) {
			// Fewer than 8 bits are left over, so there is room for 24 more.
			let value = values[i]!;
			let left = width;
			while (left > 0) {
				const step = Math.min(left, 24);
				word |= (value & ((1 << step) - 1)) << bits;
				bits += step;
				left -= step;
				value >>>= step;
				while (bits >= 8) {
					bytes[p++] = word;
					word >>>= 8;
					bits -= 8;
				}
			}
		}
	}
	out.length += width;
}

/** The most groups of 8 that stand behind one head. */
const mostGroups = 63;

/** Writes numbers as runs: values that come 8 times or more are written once, the others packed. */
export function encodeRuns(values: Int32Array | Uint8Array, start: number, end: number, width: number, out: ByteWriter): void {
	const group = new Int32Array(8);
	const valueBytes = (width + 7) >> 3;
	let buffered = 0;
	let current = 0;
	let repeated = 0;
	/** Where the head of the packed groups stands; -1 if there are none. */
	let head = -1;
	let groups = 0;

	const writeRun = (): void => {
		out.varUInt(repeated * 2);
		out.reserve(4);
		for (let i = 0; i < valueBytes; i++) out.u8((current >>> (8 * i)) & 255);
		buffered = 0;
		repeated = 0;
	};
	const closeGroups = (): void => {
		if (head >= 0) out.bytes[head] = groups * 2 + 1;
		head = -1;
		groups = 0;
	};
	const writeGroup = (): void => {
		out.reserve(width + 8);
		if (head < 0) head = out.length++;
		packGroup(group, width, out);
		groups++;
		buffered = 0;
		if (groups === mostGroups) closeGroups();
	};

	for (let i = start; i < end; i++) {
		const value = values[i]!;
		if (value === current) {
			if (++repeated > 8) continue;
		} else {
			if (repeated >= 8) writeRun();
			repeated = 1;
			current = value;
		}
		group[buffered++] = value;
		if (buffered < 8) continue;
		if (repeated >= 8) {
			buffered = 0;
			closeGroups();
		} else {
			writeGroup();
			repeated = 0;
		}
	}
	if (groups === 0 && repeated > 0 && (repeated === buffered || buffered === 0)) writeRun();
	else if (buffered > 0) {
		group.fill(0, buffered);
		writeGroup();
	}
	closeGroups();
}

/** The most bytes that runs of so many numbers can have, as the library estimates it. */
export function runsBound(width: number, count: number): number {
	const groups = Math.ceil(count / 8);
	const least = Math.max(1 + 64 * width, 5 + Math.ceil(width / 8));
	return Math.max(groups * (1 + width), groups * (1 + Math.ceil(width / 8))) + least;
}

/** Values of a column in the form in which Parquet has them. */
export type PlainValues =
	| { readonly kind: "bits"; readonly size: number; readonly bytes: Uint8Array }
	/** Numbers of 4 or 8 bytes. */
	| {
			readonly kind: "words";
			readonly size: number;
			readonly words: Int32Array<ArrayBuffer>;
			readonly wide: boolean;
			readonly isFloat: boolean;
	  }
	| { readonly kind: "fixed"; readonly size: number; readonly chars: Uint8Array; readonly width: number }
	| { readonly kind: "texts"; readonly size: number; readonly chars: Uint8Array; readonly offsets: Uint32Array };

/** Writes some values one behind the other. */
export function writePlain(values: PlainValues, from: number, to: number, out: ByteWriter): void {
	switch (values.kind) {
		case "bits": {
			const { bytes } = values;
			const size = Math.ceil((to - from) / 8);
			out.reserve(size);
			for (let i = from; i < to; i += 8) {
				let byte = 0;
				for (let k = 0; k < 8 && i + k < to; k++) if (bytes[i + k] !== 0) byte |= 1 << k;
				out.bytes[out.length++] = byte;
			}
			break;
		}
		case "words": {
			const { words, wide } = values;
			out.raw(wide ? words.subarray(2 * from, 2 * to) : words.subarray(from, to));
			break;
		}
		case "fixed":
			out.append(values.chars.subarray(from * values.width, to * values.width));
			break;
		default: {
			const { offsets, chars } = values;
			out.reserve(4 * (to - from) + offsets[to]! - offsets[from]!);
			const { bytes } = out;
			let at = out.length;
			for (let i = from; i < to; i++) {
				const start = offsets[i]!;
				const length = offsets[i + 1]! - start;
				bytes[at] = length;
				bytes[at + 1] = length >>> 8;
				bytes[at + 2] = length >>> 16;
				bytes[at + 3] = length >>> 24;
				copyBytes(chars, start, start + length, bytes, at + 4);
				at += 4 + length;
			}
			out.length = at;
		}
	}
}

/** The bytes that some values take when they stand one behind the other. */
export function plainSize(values: PlainValues, from: number, to: number): number {
	switch (values.kind) {
		case "bits":
			return Math.ceil((to - from) / 8);
		case "words":
			return (to - from) * (values.wide ? 8 : 4);
		case "fixed":
			return (to - from) * values.width;
		default:
			return 4 * (to - from) + values.offsets[to]! - values.offsets[from]!;
	}
}

const mix = (hash: number): number => {
	const mixed = Math.imul(hash ^ (hash >>> 15), 0x85ebca6b);
	return mixed ^ (mixed >>> 13);
};

/** Numbers the distinct values of a column in the order in which they come. */
export class DictionaryEncoder {
	readonly #values: PlainValues;
	/** Numbers that are compared; all kinds of not-a-number are one value. */
	readonly #keys: Int32Array | undefined;
	#table = new Int32Array(1 << 12);
	/** The first row of each entry. */
	#rows = new Int32Array(1 << 11);
	#hashes = new Int32Array(1 << 11);
	size = 0;
	/** The bytes of all entries. */
	byteSize = 0;

	constructor(values: PlainValues) {
		this.#values = values;
		if (values.kind === "words") this.#keys = values.isFloat ? withOneNaN(values.words, values.wide) : values.words;
	}

	/** Gives the numbers of the values from `from` to `to`. */
	encode(from: number, to: number, out: Int32Array, at: number): void {
		const values = this.#values;
		const keys = this.#keys;
		if (values.kind === "words") {
			if (values.wide) for (let i = from; i < to; i++) out[at++] = this.#wide(i, keys!);
			else for (let i = from; i < to; i++) out[at++] = this.#narrow(i, keys!);
		} else if (values.kind === "texts") {
			for (let i = from; i < to; i++) out[at++] = this.#bytes(i, values.chars, values.offsets[i]!, values.offsets[i + 1]!);
		} else if (values.kind === "fixed") {
			for (let i = from; i < to; i++) out[at++] = this.#bytes(i, values.chars, i * values.width, (i + 1) * values.width);
		}
	}

	#narrow(row: number, keys: Int32Array): number {
		const key = keys[row]!;
		const hash = mix(Math.imul(key, 0x9e3779b1));
		const table = this.#table;
		const mask = table.length - 1;
		for (let slot = hash & mask; ; slot = (slot + 1) & mask) {
			const entry = table[slot]! - 1;
			if (entry < 0) return this.#add(row, hash, slot, 4);
			if (keys[this.#rows[entry]!] === key) return entry;
		}
	}

	#wide(row: number, keys: Int32Array): number {
		const low = keys[2 * row]!;
		const high = keys[2 * row + 1]!;
		const hash = mix(Math.imul(low, 0x9e3779b1) ^ Math.imul(high, 0xc2b2ae35));
		const table = this.#table;
		const mask = table.length - 1;
		for (let slot = hash & mask; ; slot = (slot + 1) & mask) {
			const entry = table[slot]! - 1;
			if (entry < 0) return this.#add(row, hash, slot, 8);
			const other = this.#rows[entry]! * 2;
			if (keys[other] === low && keys[other + 1] === high) return entry;
		}
	}

	#bytes(row: number, chars: Uint8Array, start: number, end: number): number {
		let hash = end - start;
		for (let i = start; i < end; i++) hash = Math.imul(hash ^ chars[i]!, 0x01000193);
		hash = mix(hash);
		const table = this.#table;
		const mask = table.length - 1;
		for (let slot = hash & mask; ; slot = (slot + 1) & mask) {
			const entry = table[slot]! - 1;
			if (entry < 0) return this.#add(row, hash, slot, this.#values.kind === "texts" ? end - start + 4 : end - start);
			if (this.#hashes[entry] === hash && this.#isSame(this.#rows[entry]!, chars, start, end)) return entry;
		}
	}

	#isSame(row: number, chars: Uint8Array, start: number, end: number): boolean {
		const values = this.#values;
		let other: number;
		if (values.kind === "texts") {
			other = values.offsets[row]!;
			if (values.offsets[row + 1]! - other !== end - start) return false;
		} else other = row * (end - start);
		while (start < end) if (chars[start++] !== chars[other++]) return false;
		return true;
	}

	#add(row: number, hash: number, slot: number, bytes: number): number {
		const entry = this.size++;
		if (entry === this.#rows.length) {
			const rows = new Int32Array(entry * 2);
			rows.set(this.#rows);
			this.#rows = rows;
			const hashes = new Int32Array(entry * 2);
			hashes.set(this.#hashes);
			this.#hashes = hashes;
		}
		this.#rows[entry] = row;
		this.#hashes[entry] = hash;
		this.#table[slot] = entry + 1;
		this.byteSize += bytes;
		if (this.size * 2 > this.#table.length) this.#grow();
		return entry;
	}

	#grow(): void {
		const table = new Int32Array(this.#table.length * 2);
		const mask = table.length - 1;
		for (let entry = 0; entry < this.size; entry++) {
			let slot = this.#hashes[entry]! & mask;
			while (table[slot] !== 0) slot = (slot + 1) & mask;
			table[slot] = entry + 1;
		}
		this.#table = table;
	}

	/** The bits that the number of any entry needs. */
	get bitWidth(): number {
		return this.size <= 1 ? this.size : 32 - Math.clz32(this.size - 1);
	}

	/** Writes all entries. */
	write(out: ByteWriter): void {
		const values = this.#values;
		for (let entry = 0; entry < this.size; entry++) {
			const row = this.#rows[entry]!;
			writePlain(values, row, row + 1, out);
		}
	}
}

function withOneNaN(words: Int32Array, wide: boolean): Int32Array {
	const values = wide
		? new Float64Array(words.buffer, words.byteOffset, words.length / 2)
		: new Float32Array(words.buffer, words.byteOffset, words.length);
	let keys = words;
	for (let i = 0; i < values.length; i++) {
		if (!Number.isNaN(values[i]!)) continue;
		if (keys === words) keys = words.slice();
		if (wide) {
			keys[2 * i] = 0;
			keys[2 * i + 1] = 0x7ff80000;
		} else keys[i] = 0x7fc00000;
	}
	return keys;
}
