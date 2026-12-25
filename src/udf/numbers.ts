/** 64-bit integers as numbers, each rounded to the nearest one. */
export function toNumbers(data: BigInt64Array | BigUint64Array): Float64Array<ArrayBuffer> {
	const { buffer, byteOffset, length } = data;
	const low = new Uint32Array(buffer, byteOffset, length * 2);
	const high = data instanceof BigInt64Array ? new Int32Array(buffer, byteOffset, length * 2) : low;
	const numbers = new Float64Array(length);
	for (let i = 0; i < length; i++) numbers[i] = high[2 * i + 1]! * 2 ** 32 + low[2 * i]!;
	return numbers;
}
