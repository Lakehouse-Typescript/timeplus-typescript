/** Splits `[first, last]` into intervals that each have all numbers with the same beginning in binary. */
function split(first: bigint, last: bigint, visit: (first: bigint, last: bigint) => void): void {
	const width = (first ^ last).toString(2).length;
	const mask = (1n << BigInt(width - 1)) - 1n;
	if ((first & mask) === 0n && (last & mask) === mask) {
		visit(first, last);
		return;
	}
	const middle = first | mask;
	split(first, middle, visit);
	if (middle < last) split(middle + 1n, last, visit);
}

/** Every second bit of a number, starting with the lowest one. */
function evenBits(value: bigint): bigint {
	let result = 0n;
	for (let i = 0n; i < 32n; i++) result |= ((value >> (2n * i)) & 1n) << i;
	return result;
}

type Interval = readonly [first: bigint, last: bigint];

/** Calls `visit` with rectangles that together have just the points whose Morton code is in `[first, last]`. */
export function mortonRectangles(first: bigint, last: bigint, visit: (x: Interval, y: Interval) => void): void {
	split(first, last, (a, b) => visit([evenBits(a), evenBits(b)], [evenBits(a >> 1n), evenBits(b >> 1n)]));
}
