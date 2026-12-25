import { DbError } from "./errors.ts";

/** A number with a fixed count of digits behind the point. */
function fixedText(value: number, digits: number): string {
	if (Number.isNaN(value)) return "nan";
	const magnitude = Math.abs(value);
	const sign = value < 0 || Object.is(value, -0) ? "-" : "";
	if (magnitude === Number.POSITIVE_INFINITY) return `${sign}inf`;
	if (magnitude < 1e21) return sign + magnitude.toFixed(digits);
	if (magnitude < 1e60) return `${sign}${BigInt(magnitude)}.${"0".repeat(digits)}`;
	throw new DbError("CANNOT_PRINT_FLOAT_OR_DOUBLE_NUMBER", "Cannot print float or double number");
}

function readable(value: number, units: readonly string[], step: number, digits: number): string {
	let unit = 0;
	let rest = value;
	for (; unit + 1 < units.length && Math.abs(rest) >= step; unit++) rest /= step;
	return fixedText(rest, digits) + units[unit];
}

const binary = [" B", " KiB", " MiB", " GiB", " TiB", " PiB", " EiB", " ZiB", " YiB"];
const decimal = [" B", " KB", " MB", " GB", " TB", " PB", " EB", " ZB", " YB"];
const quantity = ["", " thousand", " million", " billion", " trillion", " quadrillion"];

/** `1.50 KiB` */
export const formatReadableSize = (bytes: number): string => readable(bytes, binary, 1024, 2);

/** `1.50 KB` */
export const formatReadableDecimalSize = (bytes: number): string => readable(bytes, decimal, 1000, 2);

/** `1.50 thousand` */
export const formatReadableQuantity = (value: number): string => readable(value, quantity, 1000, 2);
