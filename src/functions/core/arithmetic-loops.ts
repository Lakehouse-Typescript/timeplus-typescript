// biome-ignore-all lint/complexity/useMathMinMax: Math.min treats nan in another way and takes no bigint
/** The loops of arithmetic. Each operation has its own ones, so that the engine can compile them for one kind of array. */

export function plusDoubles(a: Float64Array, b: Float64Array, out: Float64Array, count: number): void {
	for (let i = 0; i < count; i++) out[i] = a[i]! + b[i]!;
}

export function minusDoubles(a: Float64Array, b: Float64Array, out: Float64Array, count: number): void {
	for (let i = 0; i < count; i++) out[i] = a[i]! - b[i]!;
}

export function multiplyDoubles(a: Float64Array, b: Float64Array, out: Float64Array, count: number): void {
	for (let i = 0; i < count; i++) out[i] = a[i]! * b[i]!;
}

export function plusInts(a: Int32Array, b: Int32Array, out: BigInt64Array, count: number): void {
	for (let i = 0; i < count; i++) out[i] = BigInt.asIntN(64, BigInt(a[i]!) + BigInt(b[i]!));
}

export function minusInts(a: Int32Array, b: Int32Array, out: BigInt64Array, count: number): void {
	for (let i = 0; i < count; i++) out[i] = BigInt.asIntN(64, BigInt(a[i]!) - BigInt(b[i]!));
}

export function multiplyInts(a: Int32Array, b: Int32Array, out: BigInt64Array, count: number): void {
	for (let i = 0; i < count; i++) out[i] = BigInt.asIntN(64, BigInt(a[i]!) * BigInt(b[i]!));
}

export function divideDoubles(a: Float64Array, b: Float64Array, out: Float64Array, count: number): void {
	for (let i = 0; i < count; i++) out[i] = a[i]! / b[i]!;
}

/** Division without a fraction. Exact for integers of up to 53 bits. */
export function quotientDoubles(a: Float64Array, b: Float64Array, out: Float64Array, count: number): void {
	for (let i = 0; i < count; i++) out[i] = Math.trunc(a[i]! / b[i]!);
}

export function quotientSingles(a: Float64Array, b: Float64Array, out: Float64Array, count: number): void {
	for (let i = 0; i < count; i++) out[i] = Math.fround(Math.fround(a[i]!) / Math.fround(b[i]!));
}

/** Exact for integers of up to 32 bits; for floats this is what Proton computes too. */
export function remainderDoubles(a: Float64Array, b: Float64Array, out: Float64Array, count: number): void {
	for (let i = 0; i < count; i++) {
		const x = a[i]!;
		const y = b[i]!;
		out[i] = x - Math.trunc(x / y) * y;
	}
}

export function positiveRemainderDoubles(a: Float64Array, b: Float64Array, out: Float64Array, count: number): void {
	for (let i = 0; i < count; i++) {
		const x = a[i]!;
		const y = b[i]!;
		const rest = x - Math.trunc(x / y) * y;
		out[i] = rest < 0 ? rest + Math.abs(y) : rest;
	}
}

export function leastDoubles(a: Float64Array, b: Float64Array, out: Float64Array, count: number): void {
	for (let i = 0; i < count; i++) out[i] = a[i]! < b[i]! ? a[i]! : b[i]!;
}

export function greatestDoubles(a: Float64Array, b: Float64Array, out: Float64Array, count: number): void {
	for (let i = 0; i < count; i++) out[i] = a[i]! > b[i]! ? a[i]! : b[i]!;
}

// V8 turns bigints that are read from and stored to 64-bit arrays into plain machine arithmetic, faster than two words of 32 bits.

export function plusBigs(a: BigInt64Array, b: BigInt64Array, out: BigInt64Array, count: number): void {
	for (let i = 0; i < count; i++) out[i] = BigInt.asIntN(64, a[i]! + b[i]!);
}

export function minusBigs(a: BigInt64Array, b: BigInt64Array, out: BigInt64Array, count: number): void {
	for (let i = 0; i < count; i++) out[i] = BigInt.asIntN(64, a[i]! - b[i]!);
}

export function multiplyBigs(a: BigInt64Array, b: BigInt64Array, out: BigInt64Array, count: number): void {
	for (let i = 0; i < count; i++) out[i] = BigInt.asIntN(64, a[i]! * b[i]!);
}

export function quotientBigs(a: BigInt64Array, b: BigInt64Array, out: BigInt64Array, count: number): void {
	for (let i = 0; i < count; i++) out[i] = BigInt.asIntN(64, a[i]! / b[i]!);
}

export function remainderBigs(a: BigInt64Array, b: BigInt64Array, out: BigInt64Array, count: number): void {
	for (let i = 0; i < count; i++) out[i] = BigInt.asIntN(64, a[i]! % b[i]!);
}

export function quotientUnsigned(a: BigInt64Array, b: BigInt64Array, out: BigInt64Array, count: number): void {
	if (!hasNegative(a, count) && !hasNegative(b, count)) quotientBigs(a, b, out, count);
	else for (let i = 0; i < count; i++) out[i] = BigInt.asUintN(64, a[i]!) / BigInt.asUintN(64, b[i]!);
}

export function remainderUnsigned(a: BigInt64Array, b: BigInt64Array, out: BigInt64Array, count: number): void {
	if (!hasNegative(a, count) && !hasNegative(b, count)) remainderBigs(a, b, out, count);
	else for (let i = 0; i < count; i++) out[i] = BigInt.asUintN(64, a[i]!) % BigInt.asUintN(64, b[i]!);
}

function hasNegative(values: BigInt64Array, count: number): boolean {
	const words = new Int32Array(values.buffer, values.byteOffset, count * 2);
	let signs = 0;
	for (let i = 1; i < words.length; i += 2) signs |= words[i]!;
	return signs < 0;
}

export function leastBigs(a: BigInt64Array, b: BigInt64Array, out: BigInt64Array, count: number): void {
	for (let i = 0; i < count; i++) out[i] = a[i]! < b[i]! ? a[i]! : b[i]!;
}

export function greatestBigs(a: BigInt64Array, b: BigInt64Array, out: BigInt64Array, count: number): void {
	for (let i = 0; i < count; i++) out[i] = a[i]! > b[i]! ? a[i]! : b[i]!;
}

export function andBigs(a: BigInt64Array, b: BigInt64Array, out: BigInt64Array, count: number): void {
	for (let i = 0; i < count; i++) out[i] = BigInt.asIntN(64, a[i]! & b[i]!);
}

export function orBigs(a: BigInt64Array, b: BigInt64Array, out: BigInt64Array, count: number): void {
	for (let i = 0; i < count; i++) out[i] = BigInt.asIntN(64, a[i]! | b[i]!);
}

export function xorBigs(a: BigInt64Array, b: BigInt64Array, out: BigInt64Array, count: number): void {
	for (let i = 0; i < count; i++) out[i] = BigInt.asIntN(64, a[i]! ^ b[i]!);
}

export function andDoubles(a: Float64Array, b: Float64Array, out: Float64Array, count: number): void {
	for (let i = 0; i < count; i++) out[i] = a[i]! & b[i]!;
}

export function orDoubles(a: Float64Array, b: Float64Array, out: Float64Array, count: number): void {
	for (let i = 0; i < count; i++) out[i] = a[i]! | b[i]!;
}

export function xorDoubles(a: Float64Array, b: Float64Array, out: Float64Array, count: number): void {
	for (let i = 0; i < count; i++) out[i] = a[i]! ^ b[i]!;
}
