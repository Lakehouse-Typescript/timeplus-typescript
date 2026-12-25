/** Bits from the highest to the lowest of each byte, as the codecs `DoubleDelta` and `Gorilla` store them. */
export class HighBitWriter {
	readonly #out: Uint8Array;
	#at: number;
	/** Bits that do not fill a byte yet, at the low end. */
	#bits = 0;
	#count = 0;

	constructor(out: Uint8Array, at: number) {
		this.#out = out;
		this.#at = at;
	}

	/** Writes the low `count` bits (0 to 32) of a number. */
	write(value: number, count: number): void {
		if (count > 16) {
			this.write(value >>> 16, count - 16);
			count = 16;
		}
		this.#bits = (this.#bits << count) | (value & ((1 << count) - 1));
		this.#count += count;
		while (this.#count >= 8) {
			this.#count -= 8;
			this.#out[this.#at++] = this.#bits >>> this.#count;
		}
	}

	/** Fills the last byte with zeros and gives the end of the output. */
	finish(): number {
		if (this.#count > 0) this.write(0, 8 - this.#count);
		return this.#at;
	}
}

export class HighBitReader {
	readonly #source: Uint8Array;
	readonly #end: number;
	#at: number;
	#bits = 0;
	#count = 0;

	constructor(source: Uint8Array, start: number, end: number) {
		this.#source = source;
		this.#at = start;
		this.#end = end;
	}

	get atEnd(): boolean {
		return this.#count === 0 && this.#at >= this.#end;
	}

	/** Reads up to 32 bits; behind the end there are zeros. */
	read(count: number): number {
		if (count > 16) {
			const top = this.read(count - 16);
			return ((top << 16) | this.read(16)) >>> 0;
		}
		while (this.#count < count) {
			this.#bits = (this.#bits << 8) | (this.#at < this.#end ? this.#source[this.#at]! : 0);
			this.#at++;
			this.#count += 8;
		}
		this.#count -= count;
		const value = (this.#bits >>> this.#count) & ((1 << count) - 1);
		this.#bits &= (1 << this.#count) - 1;
		return value;
	}
}
