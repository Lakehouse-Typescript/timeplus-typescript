/** Numbers of a fixed count of bits, packed from the lowest bit on, and the mix of them with repeated values that Parquet uses. */

/** Unpacks `count` numbers of `width` bits that start at a bit of `bytes`. The bytes must hold all of them. */
export function unpackBits(bytes: Uint8Array, startBit: number, width: number, count: number, out: Int32Array, at: number): void {
	const stop = at + count;
	if (width === 0) {
		out.fill(0, at, stop);
		return;
	}
	let bit = startBit & 7;
	let p = (startBit - bit) / 8;
	const mask = width === 32 ? -1 : (1 << width) - 1;
	if (bit === 0 && (width === 8 || width === 16 || width === 32)) {
		if (width === 8) for (let i = at; i < stop; i++) out[i] = bytes[p++]!;
		else if (width === 16) for (let i = at; i < stop; i++, p += 2) out[i] = bytes[p]! | (bytes[p + 1]! << 8);
		else for (let i = at; i < stop; i++, p += 4) out[i] = bytes[p]! | (bytes[p + 1]! << 8) | (bytes[p + 2]! << 16) | (bytes[p + 3]! << 24);
		return;
	}
	if (width === 1) {
		let word = bytes[p++]! >> bit;
		for (let i = at; i < stop; i++) {
			if (bit++ === 8) {
				word = bytes[p++]!;
				bit = 1;
			}
			out[i] = word & 1;
			word >>= 1;
		}
		return;
	}
	// Reads behind the end give undefined, which counts as 0.
	if (width <= 9) {
		for (let i = at; i < stop; i++) {
			out[i] = ((bytes[p]! | (bytes[p + 1]! << 8)) >> bit) & mask;
			bit += width;
			p += bit >> 3;
			bit &= 7;
		}
	} else if (width <= 17) {
		for (let i = at; i < stop; i++) {
			out[i] = ((bytes[p]! | (bytes[p + 1]! << 8) | (bytes[p + 2]! << 16)) >> bit) & mask;
			bit += width;
			p += bit >> 3;
			bit &= 7;
		}
	} else if (width <= 25) {
		for (let i = at; i < stop; i++) {
			out[i] = ((bytes[p]! | (bytes[p + 1]! << 8) | (bytes[p + 2]! << 16) | (bytes[p + 3]! << 24)) >>> bit) & mask;
			bit += width;
			p += bit >> 3;
			bit &= 7;
		}
	} else {
		for (let i = at; i < stop; i++) {
			const low = (bytes[p]! | (bytes[p + 1]! << 8) | (bytes[p + 2]! << 16) | (bytes[p + 3]! << 24)) >>> bit;
			out[i] = (bit === 0 ? low : low | (bytes[p + 4]! << (32 - bit))) & mask;
			bit += width;
			p += bit >> 3;
			bit &= 7;
		}
	}
}

/** As {@link unpackBits} for numbers of up to 8 bits. */
export function unpackBytes(bytes: Uint8Array, startBit: number, width: number, count: number, out: Uint8Array, at: number): void {
	const stop = at + count;
	let bit = startBit & 7;
	let p = (startBit - bit) / 8;
	const mask = (1 << width) - 1;
	if (width === 1) {
		let i = at;
		for (; i < stop && bit !== 0; i++) {
			out[i] = (bytes[p]! >> bit) & 1;
			if (++bit === 8) {
				bit = 0;
				p++;
			}
		}
		for (; i + 8 <= stop; i += 8) {
			const word = bytes[p++]!;
			out[i] = word & 1;
			out[i + 1] = (word >> 1) & 1;
			out[i + 2] = (word >> 2) & 1;
			out[i + 3] = (word >> 3) & 1;
			out[i + 4] = (word >> 4) & 1;
			out[i + 5] = (word >> 5) & 1;
			out[i + 6] = (word >> 6) & 1;
			out[i + 7] = word >> 7;
		}
		for (; i < stop; i++) out[i] = (bytes[p]! >> bit++) & 1;
		return;
	}
	for (let i = at; i < stop; i++) {
		out[i] = ((bytes[p]! | (bytes[p + 1]! << 8)) >> bit) & mask;
		bit += width;
		p += bit >> 3;
		bit &= 7;
	}
}

/** Reads runs: a value repeated, or groups of 8 packed values. */
export class RunDecoder {
	readonly #bytes: Uint8Array;
	#position: number;
	readonly #end: number;
	readonly #width: number;
	/** How many values are left of the run. */
	#left = 0;
	#isRepeated = false;
	#value = 0;
	/** Where the packed values go on. */
	#bit = 0;
	/** The highest value of all repeated ones, which can have more bits than it should. */
	highest = 0;

	constructor(bytes: Uint8Array, start: number, end: number, width: number) {
		this.#bytes = bytes;
		this.#position = start;
		this.#end = end;
		this.#width = width;
	}

	#next(): boolean {
		const bytes = this.#bytes;
		const width = this.#width;
		let head = 0;
		let factor = 1;
		for (;;) {
			if (this.#position >= this.#end || factor > 2 ** 28) return false;
			const byte = bytes[this.#position++]!;
			head += (byte & 127) * factor;
			if (byte < 128) break;
			factor *= 128;
		}
		const count = Math.floor(head / 2);
		if (count === 0) return false;
		if (head % 2 === 1) {
			this.#isRepeated = false;
			this.#bit = this.#position * 8;
			// The last group may be cut off behind its last value.
			const available = width === 0 ? count * 8 : Math.floor(((this.#end - this.#position) * 8) / width);
			this.#left = Math.min(count * 8, available);
			this.#position = Math.min(this.#end, this.#position + count * width);
			return this.#left > 0;
		}
		this.#isRepeated = true;
		this.#left = count;
		const size = (width + 7) >> 3;
		if (this.#position + size > this.#end) return false;
		let value = 0;
		for (let i = 0; i < size; i++) value |= bytes[this.#position++]! << (8 * i);
		this.#value = value;
		if (value > this.highest) this.highest = value;
		return true;
	}

	/** Reads up to `count` values and gives how many there were. */
	read(count: number, out: Int32Array, at: number): number {
		let done = 0;
		while (done < count) {
			if (this.#left === 0 && !this.#next()) break;
			const step = Math.min(this.#left, count - done);
			if (this.#isRepeated) out.fill(this.#value, at + done, at + done + step);
			else {
				unpackBits(this.#bytes, this.#bit, this.#width, step, out, at + done);
				this.#bit += step * this.#width;
			}
			this.#left -= step;
			done += step;
		}
		return done;
	}

	/** As {@link read} for values of up to 8 bits. */
	readBytes(count: number, out: Uint8Array, at: number): number {
		let done = 0;
		while (done < count) {
			if (this.#left === 0 && !this.#next()) break;
			const step = Math.min(this.#left, count - done);
			if (this.#isRepeated) out.fill(this.#value, at + done, at + done + step);
			else {
				unpackBytes(this.#bytes, this.#bit, this.#width, step, out, at + done);
				this.#bit += step * this.#width;
			}
			this.#left -= step;
			done += step;
		}
		return done;
	}
}

/** The bits that a number needs. */
export const bitWidth = (value: number): number => 32 - Math.clz32(value);
