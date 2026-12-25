/** Finds earlier places in a text that go on like the current one. */

const HASH_BITS = 15;

export class MatchFinder {
	/** The last place for each hash, or -1. */
	readonly #heads = new Int32Array(1 << HASH_BITS).fill(-1);
	/** For each place in the window the one before with the same hash. */
	readonly #before: Int32Array;
	readonly #mask: number;
	readonly #attempts: number;
	readonly #longest: number;
	/** The best match of the last {@link find}. */
	length = 0;
	distance = 0;

	/** `window` is a power of 2. Of each place `attempts` earlier ones are tried, for matches of up to `longest` bytes. */
	constructor(window: number, attempts: number, longest: number) {
		this.#before = new Int32Array(window);
		this.#mask = window - 1;
		this.#attempts = attempts;
		this.#longest = longest;
	}

	/** Enters a place, behind which must be 4 readable bytes, and gives the one before with the same hash. */
	enter(view: DataView, at: number): number {
		const hash = Math.imul(view.getInt32(at, true) << 8, 0x9e3779b1) >>> (32 - HASH_BITS);
		const before = this.#heads[hash]!;
		this.#heads[hash] = at;
		this.#before[at & this.#mask] = before;
		return before;
	}

	/** Enters a place and gives the length of the longest match there, or 0 if there is none of 3 bytes that is worth it. */
	find(view: DataView, at: number, end: number): number {
		let candidate = this.enter(view, at);
		const longest = Math.min(this.#longest, end - at);
		const first = at - this.#mask;
		let best = 2;
		let bestPlace = 0;
		for (let left = this.#attempts; left > 0 && candidate >= 0 && candidate >= first; left--) {
			if (view.getUint8(candidate + best) === view.getUint8(at + best)) {
				let length = 0;
				let differs = 0;
				while (length < longest) {
					differs = view.getInt32(candidate + length, true) ^ view.getInt32(at + length, true);
					if (differs !== 0) break;
					length += 4;
				}
				if (differs !== 0) length += (31 - Math.clz32(differs & -differs)) >> 3;
				if (length > longest) length = longest;
				if (length > best) {
					best = length;
					bestPlace = candidate;
					if (length === longest) break;
				}
			}
			candidate = this.#before[candidate & this.#mask]!;
		}
		this.length = best > 2 && longest > 2 ? best : 0;
		this.distance = at - bestPlace;
		return this.length;
	}

	/** Says that the text was moved to the front by `size` bytes. */
	move(size: number): void {
		for (const places of [this.#heads, this.#before]) {
			for (let i = 0; i < places.length; i++) places[i] = Math.max(places[i]! - size, -1);
		}
	}
}

/** The part of a text that a compressor still needs: a window of old bytes and the ones that are not compressed yet. */
export class CompressorInput {
	readonly bytes: Uint8Array;
	readonly view: DataView;
	/** The text to compress is `bytes[start, end)`. */
	start = 0;
	end = 0;
	readonly #window: number;
	readonly #finder: MatchFinder;

	constructor(window: number, block: number, finder: MatchFinder) {
		this.#window = window;
		this.#finder = finder;
		this.bytes = new Uint8Array(window + Math.max(4 * block, window) + 8);
		this.view = new DataView(this.bytes.buffer);
	}

	/** Takes as many bytes as there is room for up to `block` waiting ones, and gives their number. */
	fill(chunk: Uint8Array, at: number, block: number): number {
		const size = Math.min(chunk.length - at, block - (this.end - this.start));
		if (this.end + size > this.bytes.length - 8) {
			const first = this.start - this.#window;
			this.bytes.copyWithin(0, first, this.end);
			this.#finder.move(first);
			this.start -= first;
			this.end -= first;
		}
		this.bytes.set(chunk.subarray(at, at + size), this.end);
		this.end += size;
		return size;
	}
}
