import { stringToBytes } from "../common/bstr.ts";
import { cityHash64New } from "../common/hash/index.ts";

/** Primes that the hash map of libc++ takes for its number of buckets: the first one that is not less than what it asks for. */
function nextPrime(least: number): number {
	for (let candidate = least | 1; ; candidate += 2) {
		let isPrime = candidate > 1;
		for (let i = 3; i * i <= candidate; i += 2) {
			if (candidate % i === 0) {
				isPrime = false;
				break;
			}
		}
		if (isPrime) return candidate;
	}
}

interface Node<V> {
	readonly hash: bigint;
	readonly key: string | number | bigint;
	value: V;
	next: Node<V> | undefined;
}

/**
 * A map whose entries come in the order of `std::unordered_map` of libc++, in which Proton writes some states and finds names.
 * Keys are byte strings or integers.
 */
export class LibcxxMap<V> {
	/** Made when somebody looks for a key. */
	#index: Map<string | number | bigint, Node<V>> | undefined;
	#size = 0;
	readonly #head = { next: undefined as Node<V> | undefined };
	/** For each bucket the node before its first one. */
	#buckets: ({ next: Node<V> | undefined } | undefined)[] = [];
	readonly #hash: (key: string | number | bigint) => bigint;

	constructor(
		hash: (key: string | number | bigint) => bigint = (key) =>
			typeof key === "string" ? cityHash64New(stringToBytes(key)) : BigInt.asUintN(64, BigInt(key)),
	) {
		this.#hash = hash;
	}

	get size(): number {
		return this.#size;
	}

	get(key: string | number | bigint): V | undefined {
		if (!this.#index) {
			this.#index = new Map();
			for (let node = this.#head.next; node; node = node.next) this.#index.set(node.key, node);
		}
		return this.#index.get(key)?.value;
	}

	#bucket(hash: bigint): number {
		const count = this.#buckets.length;
		return (count & (count - 1)) === 0 ? Number(hash & BigInt(count - 1)) : Number(hash % BigInt(count));
	}

	/** Adds a key that is not there yet. */
	add(key: string | number | bigint, value: V): void {
		const hash = this.#hash(key);
		const count = this.#buckets.length;
		const needed = ++this.#size;
		if (needed > count) {
			const isPowerOfTwo = count > 2 && (count & (count - 1)) === 0;
			this.#rehash(Math.max(2 * count + (isPowerOfTwo ? 0 : 1), needed));
		}
		const node: Node<V> = { hash, key, value, next: undefined };
		this.#index?.set(key, node);
		const bucket = this.#bucket(hash);
		const before = this.#buckets[bucket];
		if (before) {
			node.next = before.next;
			before.next = node;
			return;
		}
		node.next = this.#head.next;
		this.#head.next = node;
		this.#buckets[bucket] = this.#head;
		if (node.next) this.#buckets[this.#bucket(node.next.hash)] = node;
	}

	#rehash(wanted: number): void {
		const count = wanted === 1 ? 2 : (wanted & (wanted - 1)) === 0 ? wanted : nextPrime(wanted);
		if (count <= this.#buckets.length) return;
		this.#buckets = new Array(count).fill(undefined);
		let before: { next: Node<V> | undefined } = this.#head;
		let node = before.next;
		if (!node) return;
		let last = this.#bucket(node.hash);
		this.#buckets[last] = before;
		before = node;
		for (node = node.next; node; node = before.next) {
			const bucket = this.#bucket(node.hash);
			if (bucket === last) {
				before = node;
				continue;
			}
			const start = this.#buckets[bucket];
			if (!start) {
				this.#buckets[bucket] = before;
				before = node;
				last = bucket;
			} else {
				before.next = node.next;
				node.next = start.next;
				start.next = node;
			}
		}
	}

	/** Makes room for some keys before they are added. */
	reserve(count: number): void {
		if (count > 0) this.#rehash(count);
	}

	/** A map with the same order in it now and later. */
	clone(copyValue: (value: V) => V): LibcxxMap<V> {
		const copy = new LibcxxMap<V>(this.#hash);
		const nodes = new Map<object, { next: Node<V> | undefined }>([[this.#head, copy.#head]]);
		let last: { next: Node<V> | undefined } = copy.#head;
		for (let node = this.#head.next; node; node = node.next) {
			const same: Node<V> = { hash: node.hash, key: node.key, value: copyValue(node.value), next: undefined };
			nodes.set(node, same);
			copy.#size++;
			last.next = same;
			last = same;
		}
		copy.#buckets = this.#buckets.map((before) => before && nodes.get(before));
		return copy;
	}

	/** What copying the map in C++ gives: its entries are added one after the other, so their order changes. */
	copy(): LibcxxMap<V> {
		const copy = new LibcxxMap<V>(this.#hash);
		copy.#rehash(this.#buckets.length);
		for (const [key, value] of this.entries()) copy.add(key, value);
		return copy;
	}

	*entries(): Generator<[string | number | bigint, V]> {
		for (let node = this.#head.next; node; node = node.next) yield [node.key, node.value];
	}
}
