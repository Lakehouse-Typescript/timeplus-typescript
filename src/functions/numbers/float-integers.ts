import { ColumnVector } from "../../columns/index.ts";

/** Floats as integers. What does not fit gives the smallest one, as the processors do that Proton runs on. */
export function floatsToIntegers({ data }: ColumnVector, kind: "i32" | "i64" | "u64"): ColumnVector {
	const rows = data.length;
	const floats = data as Float64Array | Float32Array;
	if (kind === "i32") {
		const result = new Int32Array(rows);
		for (let row = 0; row < rows; row++) {
			const value = Math.trunc(floats[row]!);
			result[row] = value >= -0x8000_0000 && value < 0x8000_0000 ? value : -0x8000_0000;
		}
		return new ColumnVector("i32", result);
	}
	const column = new ColumnVector(kind, kind === "i64" ? new BigInt64Array(rows) : new BigUint64Array(rows));
	const { words } = column;
	const limit = kind === "i64" ? 2 ** 63 : 2 ** 64;
	for (let row = 0; row < rows; row++) {
		const value = Math.trunc(floats[row]!);
		const fits = value >= -0x8000_0000_0000_0000 && value < limit;
		words[2 * row] = fits ? value : 0;
		words[2 * row + 1] = fits ? Math.floor(value / 0x1_0000_0000) : -0x8000_0000;
	}
	return column;
}
