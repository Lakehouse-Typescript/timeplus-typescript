/** Bytes behind the input that can be read as zeros, so that a decoder need not check each step. */
const PADDING = 16;

/**
 * Input that is read bit by bit and comes in parts. A decoder may read some bits past the end; it then sees that the input {@link isShort}, sets
 * `bit` back and waits for more.
 */
export class BitInput {
	bytes = new Uint8Array(PADDING);
	view = new DataView(this.bytes.buffer);
	/** Where to go on, and where the input ends. */
	bit = 0;
	end = 0;

	append(chunk: Uint8Array): void {
		const first = this.bit >>> 3;
		const rest = (this.end >>> 3) - first;
		const bytes = new Uint8Array(rest + chunk.length + PADDING);
		bytes.set(this.bytes.subarray(first, first + rest));
		bytes.set(chunk, rest);
		this.bytes = bytes;
		this.view = new DataView(bytes.buffer);
		this.bit &= 7;
		this.end = 8 * (rest + chunk.length);
	}

	get isShort(): boolean {
		return this.bit > this.end;
	}

	get isEmpty(): boolean {
		return this.bit === this.end;
	}

	/** At least 25 of the next bits. The first is the lowest. */
	peek(): number {
		return this.bit > this.end ? 0 : this.view.getInt32(this.bit >>> 3, true) >>> (this.bit & 7);
	}

	/** A number of up to 24 bits. */
	read(count: number): number {
		const value = this.peek() & ((1 << count) - 1);
		this.bit += count;
		return value;
	}

	/** The next 32 bits. The first is the highest, as bzip2 has them; the last 7 may be missing. */
	peekHigh(): number {
		return this.bit > this.end ? 0 : this.view.getInt32(this.bit >>> 3) << (this.bit & 7);
	}

	/** A number of 1 to 24 bits whose highest bit comes first. */
	readHigh(count: number): number {
		const value = this.peekHigh() >>> (32 - count);
		this.bit += count;
		return value;
	}

	skipToByte(): void {
		this.bit = (this.bit + 7) & ~7;
	}
}
