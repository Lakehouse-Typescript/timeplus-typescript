/** Prints floating point numbers from their bytes, as `printf` of C does with `%a`. */

/** The digits without zeros at the end, behind a point if there are any. */
const fraction = (digits: string): string => {
	const kept = digits.replace(/0+$/, "");
	return kept === "" ? "" : `.${kept}`;
};

const power = (exponent: number): string => `p${exponent < 0 ? "-" : "+"}${Math.abs(exponent)}`;

/** `digits` are the bytes of a float, a double or an 80 bit long double, the highest first. */
export function formatHexFloat(digits: string): string {
	const bits = BigInt(`0x${digits}`);
	const isLong = digits.length === 20;
	const isFloat = digits.length === 8;
	const mantissaBits = isLong ? 64 : isFloat ? 23 : 52;
	const exponentBits = isFloat ? 8 : isLong ? 15 : 11;
	const suffix = isLong ? "L" : isFloat ? "f" : "";
	const sign = bits >> BigInt(mantissaBits + exponentBits) ? "-" : "";
	const largest = (1 << exponentBits) - 1;
	const bias = largest >> 1;
	let exponent = Number((bits >> BigInt(mantissaBits)) & BigInt(largest));
	let mantissa = bits & ((1n << BigInt(mantissaBits)) - 1n);
	if (exponent === largest) {
		const isInfinite = (isLong ? mantissa & ((1n << 63n) - 1n) : mantissa) === 0n;
		return `${sign}${isInfinite ? "inf" : "nan"}${suffix}`;
	}
	if (exponent === 0 && mantissa === 0n) return `${sign}0x0p+0${suffix}`;
	if (isLong) {
		// The highest bit is stored too, so the first digit has four bits.
		const text = mantissa.toString(16).padStart(16, "0");
		return `${sign}0x${text[0]}${fraction(text.slice(1))}${power((exponent || 1) - bias - 3)}${suffix}`;
	}
	if (isFloat) {
		// Floats are printed as doubles.
		mantissa <<= 1n;
		if (exponent === 0) {
			exponent = 1;
			while (mantissa < 1n << 24n) {
				mantissa <<= 1n;
				exponent--;
			}
			mantissa &= (1n << 24n) - 1n;
		}
		return `${sign}0x1${fraction(mantissa.toString(16).padStart(6, "0"))}${power(exponent - bias)}${suffix}`;
	}
	const whole = exponent === 0 ? 0 : 1;
	return `${sign}0x${whole}${fraction(mantissa.toString(16).padStart(13, "0"))}${power((exponent || 1) - bias)}`;
}
