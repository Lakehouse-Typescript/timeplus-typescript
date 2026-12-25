/**
 * Numbers that are close to each other, as those of rows mostly are, need no hash table: each number of their range has a place of its own.
 * Keys are pairs of 32-bit words here, the lower one first, and have to be below 2^32.
 */

const FLIP = 0x80000000 | 0;

/** From the least to the greatest number. */
interface Span {
	readonly least: number;
	/** Less than `least` if there are no numbers. */
	readonly greatest: number;
}

const NONE: Span = { least: 0, greatest: -1 };

const sizeOf = ({ least, greatest }: Span): number => greatest - least + 1;

function together(a: Span, b: Span): Span {
	if (sizeOf(a) <= 0) return b;
	return sizeOf(b) <= 0 ? a : { least: Math.min(a.least, b.least), greatest: Math.max(a.greatest, b.greatest) };
}

/** The span of keys without those that `skip` marks. Undefined if one is not below 2^32. */
function spanOf(words: Int32Array, rows: number, skip?: Uint8Array): Span | undefined {
	let least = 0x7fffffff;
	let greatest = FLIP;
	let high = 0;
	for (let row = 0; row < rows; row++) {
		if (skip !== undefined && skip[row] !== 0) continue;
		const number = words[2 * row]! ^ FLIP;
		if (number < least) least = number;
		if (number > greatest) greatest = number;
		high |= words[2 * row + 1]!;
	}
	if (high !== 0) return undefined;
	return greatest < least ? NONE : { least: least - FLIP, greatest: greatest - FLIP };
}

/** Where places begin and how many there are, so that all of `span` have one. The next numbers may well follow in the same direction. */
function roomFor({ least, greatest }: Span, start: number, places: number): { start: number; places: number } {
	if (places === 0) return { start: least, places: greatest - least + 1 };
	const from = Math.min(least, start);
	const end = Math.max(greatest, start + places - 1);
	const size = Math.max(end - from + 1, 2 * places);
	return { start: from < start ? Math.max(0, end - size + 1) : start, places: size };
}

/** Groups may have so many numbers of a range for each key, */
const PLACES_PER_KEY = 8;
/** and more in a range of this size while few keys are known: the others often come later. */
const FIRST = { places: 1 << 21, perKey: 32 } as const;

/** The groups of the numbers of a range. */
export class NearGroups {
	#span = NONE;
	/** The number that has the first place. */
	#start = 0;
	/** The number of the group plus one for each number, or 0. */
	#places = new Int32Array(0);

	/** For keys and their groups, if they are close to each other. */
	static of(words: Int32Array, groups: Uint32Array): NearGroups | undefined {
		const span = spanOf(words, groups.length);
		if (!span || sizeOf(span) > PLACES_PER_KEY * groups.length) return undefined;
		const near = new NearGroups();
		near.#cover(span);
		for (let i = 0; i < groups.length; i++) near.#places[(words[2 * i]! >>> 0) - near.#start] = groups[i]! + 1;
		return near;
	}

	get byteSize(): number {
		return this.#places.byteLength;
	}

	#cover(span: Span): void {
		this.#span = span;
		const { length } = this.#places;
		if (span.least >= this.#start && span.greatest < this.#start + length) return;
		const { start, places } = roomFor(span, this.#start, length);
		const all = new Int32Array(places);
		if (length > 0) all.set(this.#places, this.#start - start);
		this.#start = start;
		this.#places = all;
	}

	/**
	 * Writes the group of each key to `groups`, or -1 for rows that `skip` marks. New keys get the groups from `next` on, and their rows go
	 * to `fresh`. Returns the number of new keys, or -1 without doing anything if the keys would be too far from each other with these.
	 * There are `size` keys before.
	 */
	addAll(words: Int32Array, rows: number, groups: Uint32Array, next: number, fresh: Uint32Array, size: number, skip?: Uint8Array): number {
		const more = spanOf(words, rows, skip);
		if (!more) return -1;
		const span = together(this.#span, more);
		const keys = size + rows;
		const most = Math.max(PLACES_PER_KEY * keys, Math.min(FIRST.perKey * keys, FIRST.places));
		if (sizeOf(span) > Math.max(most, this.#places.length)) return -1;
		this.#cover(span);
		const places = this.#places;
		const start = this.#start | 0;
		let added = 0;
		for (let row = 0; row < rows; row++) {
			if (skip !== undefined && skip[row] !== 0) {
				groups[row] = -1;
				continue;
			}
			const place = (words[2 * row]! - start) >>> 0;
			const known = places[place]!;
			if (known !== 0) {
				groups[row] = known - 1;
				continue;
			}
			groups[row] = next + added;
			fresh[added++] = row;
			places[place] = next + added;
		}
		return added;
	}

	/** Writes the group of each key to `groups`, or -1 as a number without a sign. */
	findAll(words: Int32Array, rows: number, groups: Uint32Array): void {
		const places = this.#places;
		const start = this.#start | 0;
		for (let row = 0; row < rows; row++) {
			const place = (words[2 * row]! - start) >>> 0;
			groups[row] = words[2 * row + 1] === 0 && place < places.length ? places[place]! - 1 : -1;
		}
	}

	/** Gives the keys in the order of their groups, whose numbers are below `count`. */
	each(count: number, take: (key: number, group: number) => void): void {
		/** The place of each group plus one. */
		const order = new Uint32Array(count);
		const places = this.#places;
		for (let place = 0; place < places.length; place++) if (places[place] !== 0) order[places[place]! - 1] = place + 1;
		for (let group = 0; group < count; group++) if (order[group] !== 0) take((this.#start + order[group]! - 1) | 0, group);
	}
}

/** Up to this number of bits for each key, or this number for all, a set keeps one bit for each number of its range. */
const BITS_PER_KEY = 64;
const FEW_BITS = 1 << 16;

/** The numbers of a range that are in a set. */
export class NearSet {
	/** Begins and ends with a whole word of bits. */
	#span = NONE;
	/** The number that has the first bit. */
	#start = 0;
	#bits = new Int32Array(0);

	/** The set of some different keys, if they are close to each other. */
	static of(words: Int32Array, count: number): NearSet | undefined {
		const near = new NearSet();
		return near.addAll(words, count, 0) < 0 ? undefined : near;
	}

	get byteSize(): number {
		return this.#bits.byteLength;
	}

	#cover(span: Span): void {
		this.#span = span;
		const count = 32 * this.#bits.length;
		if (span.least >= this.#start && span.greatest < this.#start + count) return;
		const { start, places } = roomFor(span, this.#start, count);
		const all = new Int32Array(places / 32);
		if (count > 0) all.set(this.#bits, (this.#start - start) / 32);
		this.#start = start;
		this.#bits = all;
	}

	/**
	 * Adds the keys that `skip` does not mark to the `size` ones that are there. `added[row]` becomes 1 for new ones. Returns how many
	 * there were, or -1 without doing anything if the keys would be too far from each other with these.
	 */
	addAll(words: Int32Array, rows: number, size: number, skip?: Uint8Array, added?: Uint8Array): number {
		const more = spanOf(words, rows, skip);
		if (!more) return -1;
		if (sizeOf(more) === 0) return 0;
		const span = together(this.#span, { least: more.least - (more.least % 32), greatest: more.greatest - (more.greatest % 32) + 31 });
		if (sizeOf(span) > Math.max(FEW_BITS, BITS_PER_KEY * (size + rows), 32 * this.#bits.length)) return -1;
		this.#cover(span);
		const bits = this.#bits;
		const start = this.#start | 0;
		let count = 0;
		for (let row = 0; row < rows; row++) {
			if (skip !== undefined && skip[row] !== 0) continue;
			const bit = (words[2 * row]! - start) >>> 0;
			const before = bits[bit >>> 5]!;
			const after = before | (1 << bit);
			if (before === after) continue;
			bits[bit >>> 5] = after;
			count++;
			if (added !== undefined) added[row] = 1;
		}
		return count;
	}

	/** Sets `found[row]` to 1 for keys that are there, and to 0 for others. */
	findAll(words: Int32Array, rows: number, found: Uint8Array): void {
		const bits = this.#bits;
		const start = this.#start | 0;
		for (let row = 0; row < rows; row++) {
			const bit = (words[2 * row]! - start) >>> 0;
			const word = bit >>> 5;
			found[row] = words[2 * row + 1] === 0 && word < bits.length ? (bits[word]! >>> bit) & 1 : 0;
		}
	}

	each(take: (key: number) => void): void {
		for (const [i, word] of this.#bits.entries())
			for (let rest = word; rest !== 0; rest &= rest - 1) take((this.#start + 32 * i + 31 - Math.clz32(rest & -rest)) | 0);
	}
}
