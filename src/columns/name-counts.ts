import type { ByteString } from "../common/bstr.ts";

/** The hash of V8 for longer texts is just their length. */
const longestHashed = 16_383;

/** A hash of some of the characters, enough to tell long names apart. */
function hashLong(name: ByteString): number {
	let hash = name.length;
	const mix = (at: number): void => {
		hash = Math.imul(hash ^ name.charCodeAt(at), 0x01000193);
	};
	const step = Math.floor(name.length / 256);
	for (let at = 0; at < name.length; at += step) mix(at);
	for (let i = 0; i < 64; i++) {
		mix(i);
		mix(name.length - 1 - i);
	}
	return hash;
}

/** Counts by name, in the order in which the names came. A plain `Map` gets very slow with many long names. */
export class NameCounts implements Iterable<[ByteString, number]> {
	readonly #names: ByteString[] = [];
	readonly #counts: number[] = [];
	readonly #places = new Map<ByteString, number>();
	readonly #longPlaces = new Map<number, number[]>();

	get size(): number {
		return this.#names.length;
	}

	/** Adds to the count of a name. New names are left out once there are `most`. */
	add(name: ByteString, count: number, most = Number.POSITIVE_INFINITY): void {
		const isLong = name.length > longestHashed;
		const hash = isLong ? hashLong(name) : 0;
		const candidates = isLong ? this.#longPlaces.get(hash) : undefined;
		const known = isLong ? candidates?.find((place) => this.#names[place] === name) : this.#places.get(name);
		if (known !== undefined) {
			this.#counts[known]! += count;
			return;
		}
		const place = this.#names.length;
		if (place >= most) return;
		this.#names.push(name);
		this.#counts.push(count);
		if (!isLong) this.#places.set(name, place);
		else if (candidates) candidates.push(place);
		else this.#longPlaces.set(hash, [place]);
	}

	*[Symbol.iterator](): Generator<[ByteString, number]> {
		for (let i = 0; i < this.#names.length; i++) yield [this.#names[i]!, this.#counts[i]!];
	}
}
