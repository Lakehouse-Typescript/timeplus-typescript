import { type Column, ColumnArray, ColumnNullable, ColumnVector } from "../columns/index.ts";
import { degreeFor, NumberMap } from "../processors/hash-table/maps.ts";
import { numberWords } from "../processors/hash-table/packing.ts";

const MAX_DEPTH = 1000;

/** Numbers that are collected one after the other. */
class NumberList {
	values = new Int32Array(64);
	size = 0;

	push(value: number): void {
		if (this.size === this.values.length) this.#grow(2 * this.size);
		this.values[this.size++] = value;
	}

	/** Appends numbers `[start, end)` of the list itself. */
	repeat(start: number, end: number): void {
		const size = this.size + end - start;
		if (size > this.values.length) this.#grow(2 * size);
		this.values.copyWithin(this.size, start, end);
		this.size = size;
	}

	#grow(capacity: number): void {
		const grown = new Int32Array(capacity);
		grown.set(this.values);
		this.values = grown;
	}
}

/** Lists of keys, by their numbers. */
interface KeyLists {
	readonly numbers: NumberList;
	readonly offsets: Uint32Array;
	/** How many of the keys that were asked for were there. */
	readonly found: number;
}

/** Which keys are parents of which. */
export class HierarchyTree {
	/** All keys that are children or parents. */
	readonly #index = new NumberMap("fast", true);
	/** The keys by number, as pairs of words. */
	#words = new Int32Array(128);
	/** By number of the key that of its parent, or -1 if it has none. */
	readonly #parents = new NumberList();
	/** 1 for keys that have a row of their own. */
	readonly #isKnown = new NumberList();
	/** By number of the key where its children begin. */
	#starts: Uint32Array | undefined;
	#children = new Int32Array(0);
	/** Children that have a parent, with the parent, in the order in which they came. */
	readonly #links = new NumberList();
	readonly #root: readonly [low: number, high: number] | undefined;

	/** `root` is the parent of keys that have none, as a column with one row; null if there is no such number. */
	constructor(root: Column) {
		if (root.isNullAt(0)) return;
		const words = numberWords(root instanceof ColumnNullable ? root.nested : root);
		this.#root = [words[0]!, words[1]!];
	}

	#numberOf(low: number, high: number): number {
		const next = this.#index.size;
		const number = this.#index.add(low, high, next);
		if (number !== next) return number;
		if (2 * next === this.#words.length) {
			const grown = new Int32Array(4 * next);
			grown.set(this.#words);
			this.#words = grown;
		}
		this.#words[2 * next] = low;
		this.#words[2 * next + 1] = high;
		this.#parents.push(-1);
		this.#isKnown.push(0);
		return number;
	}

	/** Adds keys and their parents. Keys that are there already stay as they are. */
	add(keys: Column, parents: Column): void {
		const keyWords = numberWords(keys);
		const parentWords = numberWords(parents instanceof ColumnNullable ? parents.nested : parents);
		for (let row = 0; row < keys.size; row++) {
			const child = this.#numberOf(keyWords[2 * row]!, keyWords[2 * row + 1]!);
			if (this.#isKnown.values[child] !== 0) continue;
			this.#isKnown.values[child] = 1;
			if (parents.isNullAt(row)) continue;
			const low = parentWords[2 * row]!;
			const high = parentWords[2 * row + 1]!;
			const parent = this.#numberOf(low, high);
			this.#links.push(child);
			this.#links.push(parent);
			if (this.#root && this.#root[0] === low && this.#root[1] === high) continue;
			this.#parents.values[child] = parent;
		}
		this.#starts = undefined;
	}

	/** Of a column with parents those that are keys, and not null or the root. */
	parentsOf(parents: Column): Column {
		const values = parents instanceof ColumnNullable ? parents.nested : parents;
		const words = numberWords(values);
		const isKey = (row: number): boolean =>
			!parents.isNullAt(row) && !(this.#root && this.#root[0] === words[2 * row] && this.#root[1] === words[2 * row + 1]);
		return values.gather(Int32Array.from({ length: values.size }, (_, row) => row).filter(isKey));
	}

	/** Sorts the children by parent, unless that is done. */
	#childrenByParent(): Uint32Array {
		if (this.#starts) return this.#starts;
		const { values, size } = this.#links;
		const starts = new Uint32Array(this.#index.size + 1);
		for (let i = 1; i < size; i += 2) starts[values[i]! + 1]!++;
		for (let i = 1; i < starts.length; i++) starts[i]! += starts[i - 1]!;
		const next = starts.slice();
		this.#children = new Int32Array(size / 2);
		for (let i = 0; i < size; i += 2) this.#children[next[values[i + 1]!]!++] = values[i]!;
		this.#starts = starts;
		return starts;
	}

	/** Bytes that Proton takes for the lists of children. */
	get byteSize(): number {
		const starts = this.#childrenByParent();
		let parents = 0;
		for (let i = 0; i + 1 < starts.length; i++) if (starts[i + 1]! > starts[i]!) parents++;
		return 16 * 2 ** degreeFor(parents) + 8 * this.#children.length;
	}

	/** Numbers of keys, or -1 for those that are not in the tree. */
	#find(keys: Column): Int32Array {
		const words = numberWords(keys);
		const numbers = new Int32Array(keys.size);
		for (let row = 0; row < numbers.length; row++) numbers[row] = this.#index.find(words[2 * row]!, words[2 * row + 1]!);
		return numbers;
	}

	/** Each key with its parents. A key that came before in the block takes over what was found for it. */
	#ancestors(keys: Column): KeyLists {
		const asked = this.#find(keys);
		const numbers = new NumberList();
		const offsets = new Uint32Array(asked.length + 1);
		const rowOf = new Int32Array(this.#index.size).fill(-1);
		const placeOf = new Int32Array(this.#index.size);
		let found = 0;
		for (let row = 0; row < asked.length; row++) {
			let number = asked[row]!;
			if (number >= 0 && this.#isKnown.values[number] !== 0) {
				for (let depth = 0; ; depth++) {
					const before = rowOf[number]!;
					if (before >= 0) {
						if (before !== row) numbers.repeat(placeOf[number]!, offsets[before + 1]!);
						break;
					}
					if (depth >= MAX_DEPTH) break;
					rowOf[number] = row;
					placeOf[number] = numbers.size;
					numbers.push(number);
					const parent = this.#parents.values[number]!;
					if (parent < 0) break;
					found++;
					number = parent;
				}
			}
			offsets[row + 1] = numbers.size;
		}
		return { numbers, offsets, found };
	}

	ancestors(keys: Column): { readonly column: Column; readonly found: number } {
		const lists = this.#ancestors(keys);
		return { column: this.#toArrays(lists), found: lists.found };
	}

	/** 1 if the key is the second one or below it. */
	isIn(keys: Column, parents: Column): { readonly mask: Uint8Array; readonly found: number } {
		const { numbers, offsets, found } = this.#ancestors(keys);
		const wanted = this.#find(parents);
		const mask = new Uint8Array(wanted.length);
		for (let row = 0; row < mask.length; row++) {
			if (wanted[row]! < 0) continue;
			for (let i = offsets[row]!; i < offsets[row + 1]!; i++) if (numbers.values[i] === wanted[row]) mask[row] = 1;
		}
		return { mask, found };
	}

	/** Keys below others. `level` is how far below, or 0 for all of them. */
	descendants(keys: Column, level: number): { readonly column: Column; readonly found: number } {
		const lists = level === 0 ? this.#allDescendants(keys) : this.#descendantsAt(keys, level);
		return { column: this.#toArrays(lists), found: lists.found };
	}

	#allDescendants(keys: Column): KeyLists {
		const starts = this.#childrenByParent();
		const children = this.#children;
		const asked = this.#find(keys);
		const numbers = new NumberList();
		const offsets = new Uint32Array(asked.length + 1);
		// Where the descendants of a key that is done stand in the list. In a loop a key may never be done: its end stays 0.
		const start = new Int32Array(this.#index.size).fill(-1);
		const end = new Int32Array(this.#index.size);
		const seenIn = new Int32Array(this.#index.size).fill(-1);
		const stack: number[] = [];
		let found = 0;
		for (let row = 0; row < asked.length; row++) {
			const key = asked[row]!;
			if (key >= 0 && starts[key]! < starts[key + 1]!) {
				found++;
				// A key and its depth; the depth -1 says that all below the key is done.
				stack.push(key, 0);
				while (stack.length > 0) {
					const depth = stack.pop()!;
					const number = stack.pop()!;
					if (depth < 0) {
						end[number] = numbers.size;
						continue;
					}
					if (seenIn[number] === row) {
						stack.length = 0;
						break;
					}
					if (start[number]! >= 0) {
						if (start[number]! <= end[number]!) {
							numbers.repeat(start[number]!, end[number]!);
							continue;
						}
						start[number] = -1;
					}
					if (starts[number] === starts[number + 1] || depth >= MAX_DEPTH) continue;
					start[number] = numbers.size;
					stack.push(number, -1);
					seenIn[number] = row;
					for (let i = starts[number]!; i < starts[number + 1]!; i++) {
						numbers.push(children[i]!);
						stack.push(children[i]!, depth + 1);
					}
				}
			}
			offsets[row + 1] = numbers.size;
		}
		return { numbers, offsets, found };
	}

	#descendantsAt(keys: Column, level: number): KeyLists {
		const starts = this.#childrenByParent();
		const children = this.#children;
		const asked = this.#find(keys);
		const numbers = new NumberList();
		const offsets = new Uint32Array(asked.length + 1);
		const seenIn = new Int32Array(this.#index.size).fill(-1);
		const stack: number[] = [];
		let found = 0;
		for (let row = 0; row < asked.length; row++) {
			const key = asked[row]!;
			if (key >= 0 && starts[key]! < starts[key + 1]!) {
				found++;
				stack.push(key, 0);
				while (stack.length > 0) {
					const depth = stack.pop()!;
					const number = stack.pop()!;
					if (seenIn[number] === row) {
						stack.length = 0;
						break;
					}
					if (starts[number] === starts[number + 1] || depth >= MAX_DEPTH || depth > level) continue;
					seenIn[number] = row;
					for (let i = starts[number]!; i < starts[number + 1]!; i++) {
						if (depth + 1 === level) numbers.push(children[i]!);
						else stack.push(children[i]!, depth + 1);
					}
				}
			}
			offsets[row + 1] = numbers.size;
		}
		return { numbers, offsets, found };
	}

	#toArrays({ numbers, offsets }: KeyLists): Column {
		const words = this.#words;
		const values = new BigUint64Array(numbers.size);
		const target = new Int32Array(values.buffer);
		for (let i = 0; i < numbers.size; i++) {
			const number = numbers.values[i]!;
			target[2 * i] = words[2 * number]!;
			target[2 * i + 1] = words[2 * number + 1]!;
		}
		return new ColumnArray(offsets, new ColumnVector("u64", values));
	}
}
