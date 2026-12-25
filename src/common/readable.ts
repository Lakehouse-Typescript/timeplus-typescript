function readable(value: number, units: readonly string[], step: number, digits: number): string {
	let unit = 0;
	let rest = value;
	for (; unit + 1 < units.length && Math.abs(rest) >= step; unit++) rest /= step;
	return rest.toFixed(digits) + units[unit];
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
