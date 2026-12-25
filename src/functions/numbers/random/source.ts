/** Random bits from the generator xoshiro128** by David Blackman and Sebastiano Vigna, which only needs integers of 32 bits. */

const state = new Int32Array(4);
let isSeeded = false;

function seed(): void {
	crypto.getRandomValues(state);
	// Zeros would stay zeros.
	state[0]! |= 1;
	isSeeded = true;
}

/** Fills an array with random bits. */
export function fillRandom(out: Int32Array): void {
	if (!isSeeded) seed();
	let [a, b, c, d] = state as unknown as [number, number, number, number];
	for (let i = 0; i < out.length; i++) {
		const product = Math.imul(b, 5);
		out[i] = Math.imul((product << 7) | (product >>> 25), 9);
		const shifted = b << 9;
		c ^= a;
		d ^= b;
		b ^= c;
		a ^= d;
		c ^= shifted;
		d = (d << 11) | (d >>> 21);
	}
	state[0] = a;
	state[1] = b;
	state[2] = c;
	state[3] = d;
}

const buffer = new Int32Array(1024);
let used = buffer.length;

/** The next 32 random bits. */
export function randomWord(): number {
	if (used === buffer.length) {
		fillRandom(buffer);
		used = 0;
	}
	return buffer[used++]!;
}

/** A random number from 0 up to but not including 1, with 53 random bits. */
export function randomUnit(): number {
	return ((randomWord() >>> 5) * 67108864 + (randomWord() >>> 6)) / 9007199254740992;
}

/** A random integer of 64 bits. */
export function randomLong(): bigint {
	return (BigInt(randomWord() >>> 0) << 32n) | BigInt(randomWord() >>> 0);
}

/** What all random functions have in common. */
export const isRandom = { cheap: true, deterministic: false, deterministicInQuery: false, ownConstants: true } as const;
