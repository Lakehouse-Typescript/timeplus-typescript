/** Lengths of Huffman codes for the counts of symbols, with no code longer than `maxBits`. Symbols that do not occur get 0. */
export function huffmanLengths(counts: ArrayLike<number>, symbols: number, maxBits: number): Uint8Array {
	const lengths = new Uint8Array(symbols);
	const used: number[] = [];
	for (let s = 0; s < symbols; s++) if (counts[s]! > 0) used.push(s);
	if (used.length === 0) return lengths;
	if (used.length === 1) {
		lengths[used[0]!] = 1;
		return lengths;
	}
	used.sort((a, b) => counts[a]! - counts[b]! || a - b);

	// Leaves are sorted, and the inner nodes come out sorted too, so the two smallest are always at the front of one of the lists.
	const leaves = used.length;
	const weight = new Float64Array(2 * leaves - 1);
	const parent = new Uint16Array(2 * leaves - 1);
	for (let i = 0; i < leaves; i++) weight[i] = counts[used[i]!]!;
	let leaf = 0;
	let inner = leaves;
	const last = 2 * leaves - 2;
	for (let node = leaves; node <= last; node++) {
		for (let k = 0; k < 2; k++) {
			const next = inner >= node || (leaf < leaves && weight[leaf]! <= weight[inner]!) ? leaf++ : inner++;
			weight[node]! += weight[next]!;
			parent[next] = node;
		}
	}
	const depth = new Uint8Array(2 * leaves - 1);
	const perLength = new Uint16Array(maxBits + 1);
	/** What the codes take of all `2 ** maxBits` codes of the greatest length. */
	let taken = 0;
	for (let node = last - 1; node >= 0; node--) {
		depth[node] = depth[parent[node]!]! + 1;
		if (node < leaves) {
			const length = Math.min(depth[node]!, maxBits);
			perLength[length]!++;
			taken += 2 ** (maxBits - length);
		}
	}
	// Cutting long codes takes too much. Each round makes a shorter code one bit longer and puts one of the longest next to it.
	for (; taken > 2 ** maxBits; taken--) {
		let length = maxBits - 1;
		while (perLength[length] === 0) length--;
		perLength[length]!--;
		perLength[length + 1]! += 2;
		perLength[maxBits]!--;
	}
	let at = 0;
	for (let length = maxBits; length > 0; length--) for (let i = perLength[length]!; i > 0; i--) lengths[used[at++]!] = length;
	return lengths;
}
