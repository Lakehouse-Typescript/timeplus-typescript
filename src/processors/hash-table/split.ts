import type { KeyTable } from "./key-table.ts";
import { APART, FIRST_DEGREE, type Growth, nextDegree } from "./maps.ts";

/**
 * With many groups Proton keeps keys in 256 tables, by a part of their hash, and groups leave in the order of these tables. Here all keys
 * stay in one table; this finds the order that they would have.
 */
const BUCKETS = 256;
/** Places for each bucket: two for groups apart, and up to four tables. */
const KINDS = 8;

/** Groups by bucket. Those of bucket `i` are `groups[ends[i]]` to `groups[ends[i + 1] - 1]`. */
export interface Buckets {
	readonly groups: Uint32Array;
	readonly ends: Uint32Array;
}

/** `before` are the groups in the order that they had when the table was split. All others were added later, one after the other. */
export function bucketsOf(table: KeyTable, before: Uint32Array): Buckets {
	const { size } = table;
	const hashes = new Int32Array(size);
	const tables = new Uint8Array(size);
	table.places({ hashes, tables });
	const starts = new Uint32Array(BUCKETS * KINDS + 1);
	const kindOf = (group: number): number => (hashes[group]! >>> 24) * KINDS + tables[group]!;
	for (let group = 0; group < size; group++) starts[kindOf(group) + 1]!++;
	for (let i = 0; i < BUCKETS * KINDS; i++) starts[i + 1]! += starts[i]!;
	const groups = new Uint32Array(size);
	const next = starts.slice();
	for (const group of before) groups[next[kindOf(group)]!++] = group;
	for (let group = before.length; group < size; group++) groups[next[kindOf(group)]!++] = group;
	const lone = new LoneTable(hashes, table.splitGrowth!);
	const ends = new Uint32Array(BUCKETS + 1);
	for (let bucket = 0; bucket < BUCKETS; bucket++) {
		for (let kind = APART.tables; kind < KINDS; kind++) {
			const at = bucket * KINDS + kind;
			lone.arrange(groups.subarray(starts[at]!, starts[at + 1]!));
		}
		ends[bucket + 1] = starts[(bucket + 1) * KINDS]!;
	}
	return { groups, ends };
}

/** Puts groups with known hashes into an empty table, one table after the other. */
class LoneTable {
	readonly #hashes: Int32Array;
	readonly #growth: Growth;
	/** Numbers of groups plus one. */
	#cells = new Uint32Array(1 << FIRST_DEGREE);

	constructor(hashes: Int32Array, growth: Growth) {
		this.#hashes = hashes;
		this.#growth = growth;
	}

	/** Brings groups into the order that they have after they were added in the order that they are in. */
	arrange(groups: Uint32Array): void {
		if (groups.length < 2) return;
		const hashes = this.#hashes;
		let degree = FIRST_DEGREE;
		let cells = this.#cells.fill(0, 0, 1 << degree);
		for (let i = 0; i < groups.length; i++) {
			const group = groups[i]!;
			const mask = (1 << degree) - 1;
			let place = hashes[group]! & mask;
			while (cells[place] !== 0) place = (place + 1) & mask;
			cells[place] = group + 1;
			if (i + 1 <= 1 << (degree - 1)) continue;
			const larger = nextDegree(degree, this.#growth);
			cells = this.#grow(degree, larger);
			degree = larger;
		}
		let at = 0;
		for (let place = 0; at < groups.length; place++) if (cells[place] !== 0) groups[at++] = cells[place]! - 1;
	}

	#grow(from: number, to: number): Uint32Array<ArrayBuffer> {
		const hashes = this.#hashes;
		const old = 1 << from;
		const mask = (1 << to) - 1;
		if (this.#cells.length <= mask) {
			const larger = new Uint32Array(mask + 1);
			larger.set(this.#cells.subarray(0, old));
			this.#cells = larger;
		} else this.#cells.fill(0, old, mask + 1);
		const cells = this.#cells;
		// keys move to the right where they have to; those that had wrapped around to the start follow at the end
		for (let place = 0; place < old || cells[place] !== 0; place++) {
			const known = cells[place]!;
			if (known === 0) continue;
			let target = hashes[known - 1]! & mask;
			while (cells[target] !== 0 && cells[target] !== known) target = (target + 1) & mask;
			if (cells[target] === known) continue;
			cells[target] = known;
			cells[place] = 0;
		}
		return cells;
	}
}
