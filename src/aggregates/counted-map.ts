/** Sorted maps with the number of times that each value was seen, which let functions like `min` take rows out again. */

export type Compare<K> = (a: K, b: K) => number;

/** The first place whose key is not less than `key`. */
function lowerBound<K>(keys: readonly K[], key: K, compare: Compare<K>): number {
	let low = 0;
	let high = keys.length;
	while (low < high) {
		const middle = (low + high) >>> 1;
		if (compare(keys[middle]!, key) < 0) low = middle + 1;
		else high = middle;
	}
	return low;
}

/** Keeps the first `limit` values by the given order. Those that come later are forgotten. */
export class CountedMap<K> {
	limit: number;
	readonly #compare: Compare<K>;
	keys: K[] = [];
	counts: number[] = [];

	constructor(limit: number, compare: Compare<K>) {
		this.limit = limit;
		this.#compare = compare;
	}

	get size(): number {
		return this.keys.length;
	}

	get #isFull(): boolean {
		return this.keys.length === this.limit;
	}

	#last(): K {
		return this.keys[this.keys.length - 1]!;
	}

	/** The place of a key, or -1. */
	#find(key: K): number {
		const at = lowerBound(this.keys, key, this.#compare);
		return at < this.keys.length && this.#compare(key, this.keys[at]!) >= 0 ? at : -1;
	}

	/** Puts a key with its count, if it is not there yet. */
	insert(key: K, count: number): void {
		const at = lowerBound(this.keys, key, this.#compare);
		if (at < this.keys.length && this.#compare(key, this.keys[at]!) >= 0) return;
		this.keys.splice(at, 0, key);
		this.counts.splice(at, 0, count);
	}

	add(key: K): void {
		if (this.#isFull && this.keys.length > 0 && this.#compare(this.#last(), key) < 0) return;
		const at = lowerBound(this.keys, key, this.#compare);
		if (at < this.keys.length && this.#compare(key, this.keys[at]!) >= 0) {
			this.counts[at]!++;
			return;
		}
		this.keys.splice(at, 0, key);
		this.counts.splice(at, 0, 1);
		this.#cut();
	}

	remove(key: K): void {
		const at = this.#find(key);
		if (at < 0 || --this.counts[at]! > 0) return;
		this.keys.splice(at, 1);
		this.counts.splice(at, 1);
	}

	#cut(): void {
		if (this.keys.length <= this.limit) return;
		this.keys.length = this.limit;
		this.counts.length = this.limit;
	}

	merge(other: CountedMap<K>): void {
		if (other.size === 0) return;
		const compare = this.#compare;
		if (this.size === 0) {
			this.#copy(other);
			return;
		}
		if (this.#isFull && compare(this.#last(), other.keys[0]!) < 0) return;
		if (other.#isFull && other.limit === this.limit && compare(other.#last(), this.keys[0]!) < 0) {
			this.#copy(other);
			return;
		}
		for (let i = 0; i < other.size; i++) {
			const key = other.keys[i]!;
			if (this.#isFull && compare(this.#last(), key) < 0) break;
			const at = this.#find(key);
			if (at >= 0) this.counts[at]! += other.counts[i]!;
			// Proton counts keys that are new here only once
			else this.insert(key, 1);
		}
		this.#cut();
	}

	#copy(other: CountedMap<K>): void {
		this.keys = other.keys.slice();
		this.counts = other.counts.slice();
	}

	clone(): CountedMap<K> {
		const copy = new CountedMap<K>(this.limit, this.#compare);
		copy.#copy(this);
		return copy;
	}
}

export interface CountedArgument<A> {
	readonly argument: A;
	count: number;
}

/** For each value the arguments that came with it. At most `limit` pairs are kept, or all if it is 0. Values are always in ascending order. */
export class CountedArgumentMap<V, A> {
	limit: number;
	readonly #compare: Compare<V>;
	readonly #same: Compare<A>;
	/** Keeps the greatest values and not the least ones. */
	readonly #maximum: boolean;
	values: V[] = [];
	entries: CountedArgument<A>[][] = [];
	/** Number of pairs. */
	size = 0;

	constructor(limit: number, maximum: boolean, compare: Compare<V>, compareArguments: Compare<A>) {
		this.limit = limit;
		this.#maximum = maximum;
		this.#compare = compare;
		this.#same = compareArguments;
	}

	get #isFull(): boolean {
		return this.limit > 0 && this.size === this.limit;
	}

	/** Compares so that the value that is kept longest is the least. */
	#order(a: V, b: V): number {
		return this.#maximum ? this.#compare(b, a) : this.#compare(a, b);
	}

	#best(): V {
		return this.values[this.#maximum ? this.values.length - 1 : 0]!;
	}

	#worst(): V {
		return this.values[this.#maximum ? 0 : this.values.length - 1]!;
	}

	#find(value: V): number {
		const at = lowerBound(this.values, value, this.#compare);
		return at < this.values.length && this.#compare(value, this.values[at]!) >= 0 ? at : -1;
	}

	#put(value: V, entries: CountedArgument<A>[]): void {
		const at = lowerBound(this.values, value, this.#compare);
		this.values.splice(at, 0, value);
		this.entries.splice(at, 0, entries);
	}

	insert(value: V, argument: A, count: number): void {
		const at = this.#find(value);
		if (at < 0) this.#put(value, [{ argument, count }]);
		else this.entries[at]!.push({ argument, count });
		this.size++;
	}

	add(value: V, argument: A): void {
		if (this.#isFull && this.#order(this.#worst(), value) < 0) return;
		const at = this.#find(value);
		const known = at < 0 ? undefined : this.entries[at]!.find((entry) => this.#same(entry.argument, argument) === 0);
		if (known) known.count++;
		else {
			if (at < 0) this.#put(value, [{ argument, count: 1 }]);
			else this.entries[at]!.push({ argument, count: 1 });
			this.size++;
		}
		this.#cut();
	}

	remove(value: V, argument: A): void {
		const at = this.#find(value);
		if (at < 0) return;
		const entries = this.entries[at]!;
		const index = entries.findIndex((entry) => this.#same(entry.argument, argument) === 0);
		if (index < 0) return;
		if (--entries[index]!.count === 0) {
			entries.splice(index, 1);
			this.size--;
		}
		if (entries.length === 0) {
			this.values.splice(at, 1);
			this.entries.splice(at, 1);
		}
	}

	#cut(): void {
		if (this.limit <= 0) return;
		while (this.size > this.limit) {
			const at = this.#maximum ? 0 : this.values.length - 1;
			const entries = this.entries[at]!;
			const extra = this.size - this.limit;
			if (extra >= entries.length) {
				this.values.splice(at, 1);
				this.entries.splice(at, 1);
				// for the greatest values Proton takes off the size of the next entry
				this.size -= this.#maximum ? (this.entries[at]?.length ?? entries.length) : entries.length;
			} else {
				entries.length -= extra;
				this.size -= extra;
			}
		}
	}

	merge(other: CountedArgumentMap<V, A>): void {
		if (other.size === 0) return;
		if (this.size === 0) {
			this.#copy(other);
			return;
		}
		if (this.#isFull && this.#order(this.#worst(), other.#best()) <= 0) return;
		if (other.#isFull && other.limit === this.limit && this.#order(other.#worst(), this.#best()) < 0) {
			this.#copy(other);
			return;
		}
		for (let i = 0; i < other.values.length; i++) {
			const from = this.#maximum ? other.values.length - 1 - i : i;
			const value = other.values[from]!;
			if (this.#isFull && this.#order(this.#worst(), value) < 0) break;
			const at = this.#find(value);
			if (at < 0) {
				this.#put(
					value,
					other.entries[from]!.map((entry) => ({ ...entry })),
				);
				this.size += other.entries[from]!.length;
				continue;
			}
			const entries = this.entries[at]!;
			for (const entry of other.entries[from]!) {
				const known = entries.find((one) => this.#same(one.argument, entry.argument) === 0);
				if (known) known.count += entry.count;
				else {
					entries.push({ ...entry });
					this.size++;
				}
			}
		}
		this.#cut();
	}

	#copy(other: CountedArgumentMap<V, A>): void {
		this.values = other.values.slice();
		this.entries = other.entries.map((entries) => entries.map((entry) => ({ ...entry })));
		this.size = other.size;
	}

	/** The first argument that came with the least or the greatest value. */
	first(): A | undefined {
		return this.entries[this.#maximum ? this.entries.length - 1 : 0]?.[0]?.argument;
	}

	clone(): CountedArgumentMap<V, A> {
		const copy = new CountedArgumentMap<V, A>(this.limit, this.#maximum, this.#compare, this.#same);
		copy.#copy(this);
		return copy;
	}
}
