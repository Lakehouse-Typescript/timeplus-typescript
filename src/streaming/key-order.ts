import type { Column } from "../columns/index.ts";
import { packedOrder } from "../processors/hash-table/choose.ts";
import { fixedWidth, packKeys, serializeKeys } from "../processors/hash-table/packing.ts";
import type { DataType } from "../types/index.ts";

/** Compares keys that are `words` long as numbers without a sign, the last word counts most. */
function compareNumbers(numbers: Uint32Array, words: number): (a: number, b: number) => number {
	return (a, b) => {
		for (let i = words - 1; i >= 0; i--) {
			const [left, right] = [numbers[a * words + i]!, numbers[b * words + i]!];
			if (left !== right) return left < right ? -1 : 1;
		}
		return 0;
	};
}

function compareTexts(at: (row: number) => Uint8Array): (a: number, b: number) => number {
	return (a, b) => {
		const [left, right] = [at(a), at(b)];
		const length = Math.min(left.length, right.length);
		for (let i = 0; i < length; i++) if (left[i] !== right[i]) return left[i]! - right[i]!;
		return left.length - right.length;
	};
}

/**
 * The numbers of the rows in the order that `HybridKeyList` of Proton has for keys: it compares them as the hash table keeps them. Keys of
 * fixed sizes are one number without a sign, also for signed types. All others, and all with nulls or dictionaries, are compared as bytes.
 */
export function orderOfKeys(keys: readonly Column[], types: readonly DataType[]): Uint32Array {
	const rows = keys[0]!.size;
	const order = Uint32Array.from({ length: rows }, (_, row) => row);
	const isPlain = types.every(({ id }) => id !== "nullable" && id !== "low_cardinality");
	const widths = keys.map((key) => (isPlain ? fixedWidth(key) : 0));
	const total = widths.reduce((sum, width) => sum + width, 0);
	if (widths.every((width) => width > 0) && total <= 32) {
		const words = total <= 16 ? 4 : 8;
		const packed = packKeys(keys, rows, { words, nullBytes: 0, order: packedOrder(widths, total) });
		return order.sort(compareNumbers(new Uint32Array(packed.buffer, packed.byteOffset, packed.length), words));
	}
	const serialized = serializeKeys(keys, rows, types);
	// The length in front of a text belongs only to the key if there are others
	const skipped = keys.length === 1 && types[0]!.id === "string" ? 8 : 0;
	return order.sort(compareTexts((row) => serialized.bytesAt(row).subarray(skipped)));
}
