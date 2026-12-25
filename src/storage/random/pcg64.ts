/**
 * The random generator `pcg64` with 128 bits of state, with which Proton makes up rows. The state is kept in five parts of 24 bits and one
 * of 8, so that all sums of products are exact in ordinary numbers.
 */
const PART = 24;
const PARTS = 6;
const BASE = 2 ** PART;
const MASK = BASE - 1;
const TOP_MASK = 0xff;
/** How many numbers are made ahead. */
const AHEAD = 128;

type Parts = readonly [number, number, number, number, number, number];
const partsOf = (value: bigint): Parts =>
	Array.from({ length: PARTS }, (_, i) =>
		Number((value >> BigInt(PART * i)) & BigInt(i === PARTS - 1 ? TOP_MASK : MASK)),
	) as unknown as Parts;

const increment = (6364136223846793005n << 64n) | 1442695040888963407n;
const [c0, c1, c2, c3, c4, c5] = partsOf(increment);
const [m0, m1, m2, m3, m4, m5] = partsOf((2549297995355413924n << 64n) | 4865540595714422341n);

export class Pcg64 {
	#state: Parts;
	/** Numbers that were made ahead, each as its low and its high word. */
	readonly #ahead = new Int32Array(2 * AHEAD);
	#used = 2 * AHEAD;
	/** The words of the number that {@link next} has got. */
	low = 0;
	high = 0;

	constructor(seed: bigint) {
		this.#state = partsOf(seed + increment);
		this.#advance(this.#ahead, 0, 0);
	}

	/** Takes a step, and makes numbers for `out[from, to)` with one more step each. */
	#advance(out: Int32Array, from: number, to: number): void {
		let [s0, s1, s2, s3, s4, s5] = this.#state;
		for (let i = from; ; i += 2) {
			const r0 = s0 * m0 + c0;
			const r1 = s0 * m1 + s1 * m0 + c1 + Math.floor(r0 / BASE);
			const r2 = s0 * m2 + s1 * m1 + s2 * m0 + c2 + Math.floor(r1 / BASE);
			const r3 = s0 * m3 + s1 * m2 + s2 * m1 + s3 * m0 + c3 + Math.floor(r2 / BASE);
			const r4 = s0 * m4 + s1 * m3 + s2 * m2 + s3 * m1 + s4 * m0 + c4 + Math.floor(r3 / BASE);
			const r5 = s0 * m5 + s1 * m4 + s2 * m3 + s3 * m2 + s4 * m1 + s5 * m0 + c5 + Math.floor(r4 / BASE);
			s0 = r0 & MASK;
			s1 = r1 & MASK;
			s2 = r2 & MASK;
			s3 = r3 & MASK;
			s4 = r4 & MASK;
			s5 = r5 & TOP_MASK;
			if (from === to) break;
			// Both halves of the state are mixed, and the top 6 bits tell how far the result is turned.
			const low = s0 ^ (s1 << 24) ^ (s2 >>> 16) ^ (s3 << 8);
			const high = (s1 >>> 8) ^ (s2 << 16) ^ s4 ^ (s5 << 24);
			const turn = s5 >>> 2;
			const shift = turn & 31;
			const back = 31 - shift;
			const swap = turn >>> 5;
			out[i + swap] = (low >>> shift) | ((high << 1) << back);
			out[i + 1 - swap] = (high >>> shift) | ((low << 1) << back);
			if (i + 2 >= to) break;
		}
		this.#state = [s0, s1, s2, s3, s4, s5];
	}

	/** Gets one number. */
	next(): void {
		const ahead = this.#ahead;
		if (this.#used === ahead.length) {
			this.#advance(ahead, 0, ahead.length);
			this.#used = 0;
		}
		this.low = ahead[this.#used]!;
		this.high = ahead[this.#used + 1]!;
		this.#used += 2;
	}

	/** Gets one number and gives what is left after a division; for divisors up to 2^32. */
	below(limit: number): number {
		this.next();
		const low = this.low >>> 0;
		const rest = (this.high >>> 0) % limit;
		if (limit <= 2097152) return (rest * 4294967296 + low) % limit;
		return (((rest * 65536 + (low >>> 16)) % limit) * 65536 + (low & 65535)) % limit;
	}

	/** Fills pairs of words with the next numbers. */
	fill(out: Int32Array): void {
		const ready = Math.min(out.length, this.#ahead.length - this.#used);
		out.set(this.#ahead.subarray(this.#used, this.#used + ready));
		this.#used += ready;
		if (ready < out.length) this.#advance(out, ready, out.length);
	}

	/** The next number as a whole. */
	long(): bigint {
		this.next();
		return (BigInt(this.high >>> 0) << 32n) | BigInt(this.low >>> 0);
	}
}
