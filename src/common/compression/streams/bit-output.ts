/** Output that is written bit by bit. A stream uses either the methods that begin with the lowest bit or the ones that begin with the highest. */
export class BitOutput {
	#bytes = new Uint8Array(1 << 12);
	#at = 0;
	#bits = 0;
	#count = 0;

	/** Makes room for so many more bytes. */
	reserve(size: number): void {
		const needed = this.#at + size + 8;
		if (needed <= this.#bytes.length) return;
		const bytes = new Uint8Array(Math.max(needed, 2 * this.#bytes.length));
		bytes.set(this.#bytes.subarray(0, this.#at));
		this.#bytes = bytes;
	}

	/** Writes a number of up to 24 bits, the lowest first. */
	write(value: number, count: number): void {
		this.#bits |= value << this.#count;
		this.#count += count;
		while (this.#count >= 8) {
			this.#bytes[this.#at++] = this.#bits;
			this.#bits >>>= 8;
			this.#count -= 8;
		}
	}

	/** Writes a number of up to 24 bits, the highest first. */
	writeHigh(value: number, count: number): void {
		this.#bits = (this.#bits << count) | value;
		this.#count += count;
		while (this.#count >= 8) {
			this.#count -= 8;
			this.#bytes[this.#at++] = this.#bits >>> this.#count;
		}
	}

	/** Fills the last byte with zeros. */
	alignLow(): void {
		if (this.#count > 0) this.write(0, 8 - this.#count);
	}

	alignHigh(): void {
		if (this.#count > 0) this.writeHigh(0, 8 - this.#count);
	}

	/** Writes whole bytes; the output must be at the start of one. */
	writeBytes(bytes: Uint8Array): void {
		this.reserve(bytes.length);
		this.#bytes.set(bytes, this.#at);
		this.#at += bytes.length;
	}

	/** Bits that are written and not taken yet. */
	get bits(): number {
		return 8 * this.#at + this.#count;
	}

	/** The whole bytes since the last call. */
	take(): Uint8Array {
		const bytes = this.#bytes.slice(0, this.#at);
		this.#at = 0;
		return bytes;
	}
}
