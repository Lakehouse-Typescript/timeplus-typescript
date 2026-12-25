/** Sorts all rotations of a text, for the Burrows–Wheeler transform. */

/** Groups of up to this many rotations are sorted by putting each one in its place. */
const SMALL_GROUP = 24;

/**
 * Gives the starts of the rotations of `bytes[0, size)` in their order. The rotations are first sorted by two bytes; each round then doubles the
 * number of bytes, since the order of the second half is known from the round before. Groups of a single rotation are done.
 */
export function sortRotations(bytes: Uint8Array, size: number): Int32Array {
	const order = new Int32Array(size);
	if (size < 2) return order;
	/** For each rotation the place of the last one that is equal so far. */
	const rank = new Int32Array(size);
	const counts = new Int32Array((1 << 16) + 1);
	const pair = (at: number) => (bytes[at]! << 8) | bytes[at + 1 === size ? 0 : at + 1]!;
	for (let i = 0; i < size; i++) counts[pair(i) + 1]!++;
	for (let i = 0; i < 1 << 16; i++) counts[i + 1]! += counts[i]!;
	for (let i = 0; i < size; i++) rank[i] = counts[pair(i) + 1]! - 1;
	for (let i = 0; i < size; i++) order[counts[pair(i)]!++] = i;

	const keys = new Int32Array(size);
	for (let half = 2; half < size; half *= 2) {
		/** Places that are done follow each other from here on; the first one of them gets their number with a minus. */
		let done = 0;
		for (let start = 0; start < size; ) {
			const first = order[start]!;
			if (first < 0) {
				start -= first;
				continue;
			}
			const end = rank[first]! + 1;
			if (end - start > 1) {
				if (done < start) order[done] = done - start;
				done = end;
				sortGroup(order, rank, keys, start, end, half, size);
			}
			start = end;
		}
		if (done === 0) break;
		if (done < size) order[done] = done - size;
	}
	// The ranks say the places again. If the text repeats itself, some rotations are equal and share one.
	keys.fill(0);
	for (let i = size - 1; i >= 0; i--) {
		const place = rank[i]!;
		order[place - keys[place]!++] = i;
	}
	return order;
}

/** Sorts a group by the ranks of the second halves, and gives its members their new ranks. */
function sortGroup(order: Int32Array, rank: Int32Array, keys: Int32Array, start: number, end: number, half: number, size: number): void {
	for (let i = start; i < end; i++) {
		const second = order[i]! + half;
		keys[i] = rank[second >= size ? second - size : second]!;
	}
	sortByKeys(order, keys, start, end);
	for (let i = end - 1, last = end - 1; i >= start; i--) {
		if (i < end - 1 && keys[i] !== keys[i + 1]) last = i;
		rank[order[i]!] = last;
	}
}

function sortByKeys(order: Int32Array, keys: Int32Array, start: number, end: number): void {
	while (end - start > SMALL_GROUP) {
		// Splits into smaller, equal and larger keys around the middle one of three.
		const [a, b, c] = [keys[start]!, keys[(start + end) >> 1]!, keys[end - 1]!];
		const middle = Math.max(Math.min(a, b), Math.min(Math.max(a, b), c));
		let low = start;
		let high = end;
		for (let i = start; i < high; ) {
			const key = keys[i]!;
			if (key < middle) swap(order, keys, i++, low++);
			else if (key > middle) swap(order, keys, i, --high);
			else i++;
		}
		// The larger part is next, so that the calls do not get deep.
		if (low - start < end - high) {
			sortByKeys(order, keys, start, low);
			start = high;
		} else {
			sortByKeys(order, keys, high, end);
			end = low;
		}
	}
	for (let i = start + 1; i < end; i++) {
		const key = keys[i]!;
		const value = order[i]!;
		let at = i;
		for (; at > start && keys[at - 1]! > key; at--) {
			keys[at] = keys[at - 1]!;
			order[at] = order[at - 1]!;
		}
		keys[at] = key;
		order[at] = value;
	}
}

function swap(order: Int32Array, keys: Int32Array, a: number, b: number): void {
	const key = keys[a]!;
	keys[a] = keys[b]!;
	keys[b] = key;
	const value = order[a]!;
	order[a] = order[b]!;
	order[b] = value;
}
