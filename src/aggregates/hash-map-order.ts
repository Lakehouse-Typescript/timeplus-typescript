import { stringToBytes } from "../common/bstr.ts";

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
	readonly #index = new Map<string | number | bigint, Node<V>>();
	readonly #head = { next: undefined as Node<V> | undefined };
	/** For each bucket the node before its first one. */
	#buckets: ({ next: Node<V> | undefined } | undefined)[] = [];
	readonly #hash: (key: string | number | bigint) => bigint;

	constructor(
		hash: (key: string | number | bigint) => bigint = (key) =>
			typeof key === "string" ? hashString(key) : BigInt.asUintN(64, BigInt(key)),
	) {
		this.#hash = hash;
	}

	get size(): number {
		return this.#index.size;
	}

	get(key: string | number | bigint): V | undefined {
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
		const needed = this.#index.size + 1;
		if (needed > count) {
			const isPowerOfTwo = count > 2 && (count & (count - 1)) === 0;
			this.#rehash(Math.max(2 * count + (isPowerOfTwo ? 0 : 1), needed));
		}
		const node: Node<V> = { hash, key, value, next: undefined };
		this.#index.set(key, node);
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
			copy.#index.set(node.key, same);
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

const MASK = (1n << 64n) - 1n;
const K0 = 0xc3a5c85c97cb3127n;
const K1 = 0xb492b66fbe98f273n;
const K2 = 0x9ae16a3b2f90404fn;
const K3 = 0xc949d7c7509e6557n;

function rotate(value: bigint, shift: bigint): bigint {
	return shift === 0n ? value : ((value >> shift) | (value << (64n - shift))) & MASK;
}

function shiftMix(value: bigint): bigint {
	return value ^ (value >> 47n);
}

function hash16(u: bigint, v: bigint): bigint {
	const multiplier = 0x9ddfea08eb382d69n;
	let a = ((u ^ v) * multiplier) & MASK;
	a ^= a >> 47n;
	let b = ((v ^ a) * multiplier) & MASK;
	b ^= b >> 47n;
	return (b * multiplier) & MASK;
}

/** `std::hash` of libc++ for strings: the first version of CityHash64. */
export function hashString(text: string): bigint {
	const bytes = stringToBytes(text);
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
	const length = bytes.length;
	const size = BigInt(length);
	const u64 = (at: number) => view.getBigUint64(at, true);
	const u32 = (at: number) => BigInt(view.getUint32(at, true));
	if (length <= 16) {
		if (length > 8) {
			const a = u64(0);
			const b = u64(length - 8);
			return hash16(a, rotate((b + size) & MASK, size)) ^ b;
		}
		if (length >= 4) return hash16((size + (u32(0) << 3n)) & MASK, u32(length - 4));
		if (length > 0) {
			const y = BigInt(bytes[0]! + (bytes[length >> 1]! << 8));
			const z = BigInt(length + (bytes[length - 1]! << 2));
			return (shiftMix(((y * K2) ^ (z * K3)) & MASK) * K2) & MASK;
		}
		return K2;
	}
	if (length <= 32) {
		const a = (u64(0) * K1) & MASK;
		const b = u64(8);
		const c = (u64(length - 8) * K2) & MASK;
		const d = (u64(length - 16) * K0) & MASK;
		return hash16((rotate((a - b) & MASK, 43n) + rotate(c, 30n) + d) & MASK, (a + rotate(b ^ K3, 20n) - c + size) & MASK);
	}
	if (length <= 64) {
		const parts = (from: number, z0: bigint, a0: bigint): [bigint, bigint] => {
			let z = z0;
			let a = a0;
			const b = rotate((a + z) & MASK, 52n);
			let c = rotate(a, 37n);
			a = (a + u64(from + 8)) & MASK;
			c = (c + rotate(a, 7n)) & MASK;
			a = (a + u64(from + 16)) & MASK;
			z = (a + z) & MASK;
			return [z, (b + rotate(a, 31n) + c) & MASK];
		};
		const [vf, vs] = parts(0, u64(24), (u64(0) + (size + u64(length - 16)) * K0) & MASK);
		const [wf, ws] = parts(length - 32, u64(length - 8), (u64(16) + u64(length - 32)) & MASK);
		const r = shiftMix(((vf + ws) * K2 + (wf + vs) * K0) & MASK);
		return (shiftMix((r * K0 + vs) & MASK) * K2) & MASK;
	}
	const weak = (at: number, a0: bigint, b0: bigint): [bigint, bigint] => {
		let a = (a0 + u64(at)) & MASK;
		const z = u64(at + 24);
		let b = rotate((b0 + a + z) & MASK, 21n);
		const c = a;
		a = (a + u64(at + 8) + u64(at + 16)) & MASK;
		b = (b + rotate(a, 44n)) & MASK;
		return [(a + z) & MASK, (b + c) & MASK];
	};
	let x = u64(length - 40);
	let y = (u64(length - 16) + u64(length - 56)) & MASK;
	let z = hash16((u64(length - 48) + size) & MASK, u64(length - 24));
	let v = weak(length - 64, size, z);
	let w = weak(length - 32, (y + K1) & MASK, x);
	x = (x * K1 + u64(0)) & MASK;
	let at = 0;
	for (let rest = (length - 1) & ~63; rest !== 0; rest -= 64, at += 64) {
		x = (rotate((x + y + v[0] + u64(at + 8)) & MASK, 37n) * K1) & MASK;
		y = (rotate((y + v[1] + u64(at + 48)) & MASK, 42n) * K1) & MASK;
		x ^= w[1];
		y = (y + v[0] + u64(at + 40)) & MASK;
		z = (rotate((z + w[0]) & MASK, 33n) * K1) & MASK;
		v = weak(at, (v[1] * K1) & MASK, (x + w[0]) & MASK);
		w = weak(at + 32, (z + w[1]) & MASK, (y + u64(at + 16)) & MASK);
		[z, x] = [x, z];
	}
	return hash16((hash16(v[0], w[0]) + shiftMix(y) * K1 + z) & MASK, (hash16(v[1], w[1]) + x) & MASK);
}
