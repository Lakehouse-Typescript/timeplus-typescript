/** Where the values of a column gather before they become a column of ours. A value has a slot; slots without a value are null. */

/** Values that all take the same count of bytes. */
export class FixedValues {
	readonly width: number;
	bytes: Uint8Array;
	/** The same memory as words of 32 bits, if the width allows that. */
	words: Int32Array;

	constructor(width: number, capacity: number) {
		this.width = width;
		const buffer = new ArrayBuffer((width * capacity + 7) & ~7);
		this.bytes = new Uint8Array(buffer);
		this.words = new Int32Array(buffer);
	}

	/** Makes room for so many slots. */
	reserve(slots: number): void {
		const needed = slots * this.width;
		if (needed <= this.bytes.length) return;
		const buffer = new ArrayBuffer((Math.max(needed, this.bytes.length * 2) + 7) & ~7);
		const bytes = new Uint8Array(buffer);
		bytes.set(this.bytes);
		this.bytes = bytes;
		this.words = new Int32Array(buffer);
	}

	/** Moves the first `values` values behind `at` to the slots of `count` that are not null. */
	spread(at: number, count: number, values: number, nulls: Uint8Array): void {
		const { width, bytes, words } = this;
		let from = at + values;
		if (width === 4) {
			for (let to = at + count - 1; to >= at; to--) words[to] = nulls[to] === 1 ? 0 : words[--from]!;
		} else if (width === 8) {
			for (let to = at + count - 1; to >= at; to--) {
				if (nulls[to] === 1) {
					words[2 * to] = 0;
					words[2 * to + 1] = 0;
				} else {
					from--;
					words[2 * to] = words[2 * from]!;
					words[2 * to + 1] = words[2 * from + 1]!;
				}
			}
		} else if (width === 1) {
			for (let to = at + count - 1; to >= at; to--) bytes[to] = nulls[to] === 1 ? 0 : bytes[--from]!;
		} else {
			for (let to = at + count - 1; to >= at; to--) {
				if (nulls[to] === 1) bytes.fill(0, to * width, (to + 1) * width);
				else {
					from--;
					if (from !== to) bytes.copyWithin(to * width, from * width, (from + 1) * width);
				}
			}
		}
	}
}

/** Texts one behind the other. */
export class TextValues {
	offsets: Uint32Array;
	chars: Uint8Array;

	constructor(capacity: number) {
		this.offsets = new Uint32Array(capacity + 1);
		this.chars = new Uint8Array(0);
	}

	reserve(slots: number): void {
		if (slots < this.offsets.length) return;
		const offsets = new Uint32Array(Math.max(slots + 1, this.offsets.length * 2));
		offsets.set(this.offsets);
		this.offsets = offsets;
	}

	/** Makes room for so many characters in all. */
	reserveChars(size: number): void {
		if (size <= this.chars.length) return;
		const chars = new Uint8Array(this.chars.length === 0 ? size : Math.max(size, this.chars.length * 2));
		chars.set(this.chars);
		this.chars = chars;
	}

	spread(at: number, count: number, values: number, nulls: Uint8Array): void {
		const { offsets } = this;
		let from = at + values;
		for (let to = at + count; to > at; to--) {
			offsets[to] = offsets[from]!;
			if (nulls[to - 1] === 0) from--;
		}
	}
}

export type Values = FixedValues | TextValues;

/** Copies a few or many bytes. */
export function copyBytes(from: Uint8Array, start: number, end: number, to: Uint8Array, at: number): void {
	if (end - start > 32) to.set(from.subarray(start, end), at);
	else while (start < end) to[at++] = from[start++]!;
}
