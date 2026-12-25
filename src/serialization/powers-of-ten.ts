const LEAST = -292;
const GREATEST = 324;

/** The highest 128 bits of a power of ten, rounded up. */
function highestBits(exponent: number): bigint {
	const power = 10n ** BigInt(Math.abs(exponent));
	const size = power.toString(2).length;
	if (exponent < 0) return ((1n << BigInt(127 + size)) + power - 1n) / power;
	if (size <= 128) return power << BigInt(128 - size);
	const rest = BigInt(size - 128);
	return (power + (1n << rest) - 1n) >> rest;
}

let made: Uint8Array | undefined;

/** The table of the kernel that writes floats: 10^-292 to 10^324, the upper half of each first. */
export function powersOfTen(): Uint8Array {
	if (made) return made;
	const halves = new BigUint64Array(2 * (GREATEST - LEAST + 1));
	for (let exponent = LEAST; exponent <= GREATEST; exponent++) {
		const bits = highestBits(exponent);
		halves[2 * (exponent - LEAST)] = bits >> 64n;
		halves[2 * (exponent - LEAST) + 1] = BigInt.asUintN(64, bits);
	}
	made = new Uint8Array(halves.buffer);
	return made;
}
