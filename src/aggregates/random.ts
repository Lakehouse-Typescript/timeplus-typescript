/** The random generator `pcg32_fast`, which Proton uses to choose samples. */
import type { ByteReader, ByteWriter } from "../common/bytes.ts";
import { DbError } from "../common/errors.ts";

const MULTIPLIER = "6364136223846793005";
const MULTIPLIER_LOW = 0x4c957f2d;
const MULTIPLIER_TOP = 0x5851f42d;
const TWO_32 = 4294967296;

/** The upper 32 bits of the product of two unsigned integers. */
function multiplyTop(a: number, b: number): number {
	const a0 = a & 65535;
	const a1 = a >>> 16;
	const b0 = b & 65535;
	const b1 = b >>> 16;
	const middle = a1 * b0 + ((a0 * b0) >>> 16);
	const other = a0 * b1 + (middle & 65535);
	return (a1 * b1 + Math.floor(middle / 65536) + Math.floor(other / 65536)) | 0;
}

export class Pcg32 {
	#low = 0;
	#top = 0;

	/** Without a seed it starts as in C++, always in the same state. */
	constructor(seed = 0xcafef00dd15ea5e5n) {
		this.#set(seed | 3n);
	}

	#set(state: bigint): void {
		this.#low = Number(BigInt.asIntN(32, state));
		this.#top = Number(BigInt.asIntN(32, state >> 32n));
	}

	/** The next 32 random bits as an unsigned integer. */
	next(): number {
		const low = this.#low;
		const top = this.#top;
		this.#low = Math.imul(low, MULTIPLIER_LOW);
		this.#top = (multiplyTop(low, MULTIPLIER_LOW) + Math.imul(low, MULTIPLIER_TOP) + Math.imul(top, MULTIPLIER_LOW)) | 0;
		// state ^= state >> 22, then 32 bits from a place that the upper bits tell
		const shift = 22 + (top >>> 29);
		const mixedLow = low ^ ((low >>> 22) | (top << 10));
		const mixedTop = top ^ (top >>> 22);
		return ((mixedLow >>> shift) | (mixedTop << (32 - shift))) >>> 0;
	}

	/** A random number below `limit`. */
	below(limit: number): number {
		if (limit < TWO_32) return this.next() % limit;
		const top = BigInt(this.next()) << 32n;
		return Number((top + BigInt(this.next())) % BigInt(limit));
	}

	#state(): bigint {
		return (BigInt(this.#top >>> 0) << 32n) | BigInt(this.#low >>> 0);
	}

	write(output: ByteWriter): void {
		output.string(`${MULTIPLIER} 0 ${this.#state()}`);
	}

	read(input: ByteReader): this {
		const [multiplier, increment, state] = input.string().split(" ") as [string, string, string];
		if (multiplier !== MULTIPLIER)
			throw new DbError("INCORRECT_DATA", `Incorrect multiplier in pcg32: expected ${MULTIPLIER}, got ${multiplier}`);
		if (increment !== "0") throw new DbError("INCORRECT_DATA", `Incorrect increment in pcg32: expected 0, got ${increment}`);
		this.#set(BigInt(state));
		return this;
	}

	clone(): Pcg32 {
		const copy = new Pcg32();
		copy.#low = this.#low;
		copy.#top = this.#top;
		return copy;
	}
}

/** A seed that is another one each time. */
export function randomSeed(): bigint {
	return (BigInt(Math.floor(Math.random() * TWO_32)) << 32n) | BigInt(Math.floor(Math.random() * TWO_32));
}
