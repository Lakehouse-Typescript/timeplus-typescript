/** Where the records of keys are, by the hash of the key. Different keys can have the same hash. */
export class ColdIndex {
	#hashes = new Uint32Array(16);
	/** The address plus one, 0 where a slot is empty. */
	#places = new Float64Array(16);
	#mask = 15;
	size = 0;

	add(hash: number, address: number): void {
		if (4 * (this.size + 1) > 3 * this.#places.length) this.#resize(2 * this.#places.length, () => true);
		this.#put(hash, address + 1);
		this.size++;
	}

	#put(hash: number, place: number): void {
		let slot = hash & this.#mask;
		while (this.#places[slot] !== 0) slot = (slot + 1) & this.#mask;
		this.#hashes[slot] = hash;
		this.#places[slot] = place;
	}

	/** Moves what is kept to new arrays. */
	#resize(length: number, keeps: (address: number) => boolean): void {
		const [hashes, places] = [this.#hashes, this.#places];
		this.#hashes = new Uint32Array(length);
		this.#places = new Float64Array(length);
		this.#mask = length - 1;
		this.size = 0;
		for (let slot = 0; slot < places.length; slot++) {
			const place = places[slot]!;
			if (place === 0 || !keeps(place - 1)) continue;
			this.#put(hashes[slot]!, place);
			this.size++;
		}
	}

	/** The first slot from this one on that has a hash, or -1. */
	#find(hash: number, slot: number): number {
		for (let at = slot & this.#mask; this.#places[at] !== 0; at = (at + 1) & this.#mask) if (this.#hashes[at] === hash) return at;
		return -1;
	}

	/** Calls `use` with the address of each record that has this hash. */
	find(hash: number, use: (address: number) => void): void {
		for (let slot = this.#find(hash, hash); slot >= 0; slot = this.#find(hash, slot + 1)) use(this.#places[slot]! - 1);
	}

	/** The addresses of all records. */
	addresses(): Float64Array {
		return this.#places.filter((place) => place !== 0).map((place) => place - 1);
	}

	#slotOf(hash: number, address: number): number {
		let slot = this.#find(hash, hash);
		while (slot >= 0 && this.#places[slot] !== address + 1) slot = this.#find(hash, slot + 1);
		return slot;
	}

	has(hash: number, address: number): boolean {
		return this.#slotOf(hash, address) >= 0;
	}

	move(hash: number, from: number, to: number): void {
		this.#places[this.#slotOf(hash, from)] = to + 1;
	}

	/** Takes a record out, and closes the gap that it leaves. Returns whether it was there. */
	remove(hash: number, address: number): boolean {
		let gap = this.#slotOf(hash, address);
		if (gap < 0) return false;
		const mask = this.#mask;
		for (let slot = (gap + 1) & mask; this.#places[slot] !== 0; slot = (slot + 1) & mask) {
			const home = this.#hashes[slot]! & mask;
			// An entry can fill the gap unless its search begins behind that.
			if (((slot - home) & mask) < ((slot - gap) & mask)) continue;
			this.#hashes[gap] = this.#hashes[slot]!;
			this.#places[gap] = this.#places[slot]!;
			gap = slot;
		}
		this.#places[gap] = 0;
		this.size--;
		return true;
	}

	keepOnly(keeps: (address: number) => boolean): void {
		this.#resize(this.#places.length, keeps);
		let length = this.#places.length;
		while (length > 16 && 4 * this.size < length) length /= 2;
		if (2 * length < this.#places.length) this.#resize(length, () => true);
	}
}
