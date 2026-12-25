import { stringToBytes } from "./bstr.ts";
import { cityHash64New } from "./hash/city.ts";

/** The order in which a hash map of libc++ gives its entries, which can be seen where Proton writes such a map out. */

function isPrime(number: number): boolean {
	for (let divisor = 2; divisor * divisor <= number; divisor++) if (number % divisor === 0) return false;
	return true;
}

const isPowerOf2 = (number: number): boolean => number > 2 && (number & (number - 1)) === 0;

/**
 * Puts strings that are all different into a map one after the other, and gives them as the map has them. The map has been told before that
 * there will be so many as `reserved` says.
 */
export function unorderedStrings(names: readonly string[], reserved = 0): string[] {
	const hashes = names.map((name) => cityHash64New(stringToBytes(name)));
	let count = 0;
	/** The entry behind each one; -1 at the end. The last one stands for the start of the list. */
	const next = new Int32Array(names.length + 1).fill(-1);
	const head = names.length;
	/** The entry before the first one of each bucket, or -1 if the bucket is empty. */
	let buckets = new Int32Array(0);
	const bucketOf = (entry: number): number => Number(BigInt.asUintN(64, hashes[entry]!) % BigInt(count));

	function rehash(wanted: number): void {
		let size = wanted === 1 ? 2 : wanted;
		if (size !== 2 && !isPowerOf2(size)) while (!isPrime(size)) size++;
		if (size <= count) return;
		count = size;
		buckets = new Int32Array(count).fill(-1);
		let before = next[head]!;
		if (before < 0) return;
		let bucket = bucketOf(before);
		buckets[bucket] = head;
		for (let entry = next[before]!; entry >= 0; entry = next[before]!) {
			const own = bucketOf(entry);
			if (own !== bucket && buckets[own]! >= 0) {
				next[before] = next[entry]!;
				next[entry] = next[buckets[own]!]!;
				next[buckets[own]!] = entry;
				continue;
			}
			if (own !== bucket) {
				buckets[own] = before;
				bucket = own;
			}
			before = entry;
		}
	}

	if (reserved > 0) rehash(reserved);
	names.forEach((_, entry) => {
		if (entry + 1 > count) rehash(Math.max(2 * count + (isPowerOf2(count) ? 0 : 1), entry + 1));
		const bucket = bucketOf(entry);
		const before = buckets[bucket]!;
		if (before >= 0) {
			next[entry] = next[before]!;
			next[before] = entry;
			return;
		}
		next[entry] = next[head]!;
		next[head] = entry;
		buckets[bucket] = head;
		if (next[entry]! >= 0) buckets[bucketOf(next[entry]!)] = entry;
	});
	const order: string[] = [];
	for (let entry = next[head]!; entry >= 0; entry = next[entry]!) order.push(names[entry]!);
	return order;
}
