/** Lists of values with their counts, the most frequent first, as the functions of the `top_k` family keep them. */
import type { Column, ColumnBuilder } from "../columns/index.ts";
import { bytesToString, stringToBytes } from "../common/bstr.ts";
import { ByteReader, ByteWriter } from "../common/bytes.ts";
import { fail } from "../common/errors.ts";
import { crc32cWords } from "../common/hash/index.ts";
import type { DataType } from "../types/index.ts";
import { arenaReader, arenaRows, isPlain, plainReader, plainRows, type RowBytes } from "./arena-values.ts";
import { stringHash, writeWords } from "./hash-tables.ts";
import { sortList } from "./libcxx.ts";
import { numericWidth } from "./numbers.ts";
import { numberWords, wideWords } from "./unique-hashes.ts";
import { type NumberKind, numberKindOf, readNumber } from "./value-list.ts";
import { wideCrc } from "./weight-tables.ts";

/** An unsigned integer with 64 bits: a number while it is a safe one. */
export type Count = number | bigint;

const wrapped = (value: bigint): Count => {
	const count = BigInt.asUintN(64, value);
	return count <= 9007199254740991n ? Number(count) : count;
};

function plus(a: Count, b: Count): Count {
	if (typeof a === "number" && typeof b === "number") {
		const sum = a + b;
		if (sum <= Number.MAX_SAFE_INTEGER) return sum;
	}
	return wrapped(BigInt(a) + BigInt(b));
}

const minus = (a: Count, b: Count): Count =>
	typeof a === "number" && typeof b === "number" && a >= b ? a - b : wrapped(BigInt(a) - BigInt(b));

/** A count from its two words. */
export const countOf = (low: number, top: number): Count =>
	top >>> 21 === 0 ? top * 4294967296 + (low >>> 0) : (BigInt(top >>> 0) << 32n) | BigInt(low >>> 0);

const readCount = (input: ByteReader): Count => wrapped(input.varUInt64());

/** A value that can be looked up. Numbers with up to 64 bits have their words, all others are byte strings. */
export interface Key {
	id: number | bigint | string;
	low: number;
	top: number;
}

interface Counter extends Key {
	slot: number;
	count: Count;
	error: Count;
}

const isAhead = (a: Counter, b: Counter): boolean => a.count > b.count || (!(a.count < b.count) && a.error < b.error);

/** How the values of a type are looked up and written. */
export interface Keys {
	/** Whether Proton keeps values of the type as numbers and not as texts. */
	readonly areNumbers: boolean;
	/** The bytes that Proton counts for a key. */
	size(key: Key): number;
	/** Gives a function that turns `key` into the value of a row. */
	rows(column: Column, key: Key): (row: number) => void;
	hash(key: Key): number;
	write(key: Key, output: ByteWriter): void;
	read(input: ByteReader, key: Key): void;
	append(key: Key, output: ColumnBuilder): void;
}

/** Keys that are numbers with up to 64 bits. */
export interface NumberKeys extends Keys {
	/** The bytes of a number. */
	readonly width: number;
	readonly isFloat: boolean;
	/** Turns `key` into the number with these words. */
	load(low: number, top: number, key: Key): void;
}

export const areNumberKeys = (keys: Keys): keys is NumberKeys => "load" in keys;

export const newKey = (): Key => ({ id: 0, low: 0, top: 0 });

/** Types that Proton keeps as numbers. */
export function keysOf(type: DataType, others: RegExp): Keys {
	const width = numericWidth(type) || (others.test(type.id) ? (type.id === "date" ? 2 : 4) : 0);
	if (width === 0) return textKeys(type);
	return width > 8 ? wideKeys(type, width) : smallKeys(type, width);
}

function smallKeys(type: DataType, width: number): NumberKeys {
	const kind = numberKindOf(type);
	const isFloat = kind === "f32" || kind === "f64";
	const float = new DataView(new ArrayBuffer(8));
	const setId = (key: Key): void => {
		const { low, top } = key;
		if (!isFloat) {
			key.id = countOf(low, top);
			return;
		}
		// both zeros are the same key
		if (width === 4) {
			float.setInt32(0, low);
			key.id = float.getFloat32(0);
		} else {
			float.setInt32(0, top);
			float.setInt32(4, low);
			key.id = float.getFloat64(0);
		}
		if (Number.isNaN(key.id)) key.id = (BigInt(top >>> 0) << 32n) | BigInt(low >>> 0);
	};
	const append = numberAppender(kind);
	const bytes = new ByteWriter(8);
	const load = (low: number, top: number, key: Key): void => {
		key.low = low;
		key.top = top;
		setId(key);
	};
	return {
		areNumbers: true,
		width,
		isFloat,
		load,
		size: () => width,
		rows(column, key) {
			const words = numberWords(column, false);
			return (row) => load(words[2 * row]!, words[2 * row + 1]!, key);
		},
		hash: ({ low, top }) => crc32cWords(-1, low, top),
		write: ({ low, top }, output) => writeWords(output, low, top, width),
		read(input, key) {
			const low = width === 1 ? input.u8() : width === 2 ? input.u16() : input.i32();
			load(low, width === 8 ? input.i32() : 0, key);
		},
		append({ low, top }, output) {
			bytes.clear();
			writeWords(bytes, low, top, width);
			append(bytes.view(), output);
		},
	};
}

const numberAppender =
	(kind: NumberKind) =>
	(bytes: Uint8Array, output: ColumnBuilder): void =>
		output.append(readNumber(kind, new ByteReader(bytes)));

function wideKeys(type: DataType, width: number): Keys {
	const append = numberAppender(numberKindOf(type));
	return {
		areNumbers: true,
		size: () => width,
		rows(column, key) {
			const words = wideWords(column);
			const bytes = new Uint8Array(words.buffer, words.byteOffset, words.byteLength);
			return (row) => {
				key.id = bytesToString(bytes, row * width, (row + 1) * width);
			};
		},
		hash: ({ id }) => wideCrc(stringToBytes(id as string), 0, width),
		write: ({ id }, output) => output.text(id as string),
		read(input, key) {
			key.id = input.text(width);
		},
		append: ({ id }, output) => append(stringToBytes(id as string), output),
	};
}

function textKeys(type: DataType): Keys {
	const isWhole = isPlain(type);
	const readValue = arenaReader(type);
	const append = isWhole ? plainReader(type) : (bytes: Uint8Array, output: ColumnBuilder) => readValue(new ByteReader(bytes), output);
	return {
		areNumbers: false,
		size: ({ id }) => 16 + (id as string).length,
		rows(column, key) {
			const rows: RowBytes = isWhole ? plainRows(column) : arenaRows([column]);
			return (row) => {
				rows.load(row);
				key.id = bytesToString(rows.bytes, rows.start, rows.end);
			};
		},
		hash({ id }) {
			const bytes = stringToBytes(id as string);
			return stringHash(bytes, 0, bytes.length);
		},
		write: ({ id }, output) => output.string(id as string),
		read(input, key) {
			key.id = input.string();
		},
		append: ({ id }, output) => append(stringToBytes(id as string), output),
	};
}

/** Counters in the order of their counts. */
export abstract class Counters {
	readonly keys: Keys;
	protected list: Counter[] = [];
	protected readonly map = new Map<Key["id"], Counter>();

	constructor(keys: Keys) {
		this.keys = keys;
	}

	get size(): number {
		return this.list.length;
	}

	abstract insert(key: Key, increment: Count, error: Count): void;

	protected push(key: Key, count: Count, error: Count): void {
		const counter: Counter = { id: key.id, low: key.low, top: key.top, slot: this.list.length, count, error };
		this.list.push(counter);
		this.map.set(counter.id, counter);
		this.#moveUp(counter);
	}

	/** Adds to the counter of a key if there is one. */
	protected increase(key: Key, increment: Count, error: Count): boolean {
		const counter = this.map.get(key.id);
		if (!counter) return false;
		counter.count = plus(counter.count, increment);
		counter.error = plus(counter.error, error);
		this.#moveUp(counter);
		return true;
	}

	#moveUp(counter: Counter): void {
		const { list } = this;
		let { slot } = counter;
		for (; slot > 0 && isAhead(counter, list[slot - 1]!); slot--) {
			list[slot] = list[slot - 1]!;
			list[slot]!.slot = slot;
		}
		list[slot] = counter;
		counter.slot = slot;
	}

	/** Appends the first `count` values, with their counts and errors where there are columns for them. */
	appendTop(count: number, values: ColumnBuilder, counts?: ColumnBuilder, errors?: ColumnBuilder): void {
		for (let i = 0; i < this.list.length && i < count; i++) {
			const counter = this.list[i]!;
			this.keys.append(counter, values);
			counts?.append(BigInt(counter.count));
			errors?.append(BigInt(counter.error));
		}
	}

	write(output: ByteWriter): void {
		output.varUInt(this.size);
		for (const counter of this.list) {
			this.keys.write(counter, output);
			output.varUInt(counter.count);
			output.varUInt(counter.error);
		}
	}

	protected copyFrom(other: Counters): void {
		this.list = other.list.map((counter) => ({ ...counter }));
		this.#rebuild();
	}

	#rebuild(): void {
		this.map.clear();
		for (const counter of this.list) this.map.set(counter.id, counter);
	}

	/** Sorts after a merge and leaves only the first `capacity` counters. */
	protected settle(capacity: number): void {
		sortList(this.list, isAhead);
		if (this.list.length > capacity) this.list.length = capacity;
		this.list.forEach((counter, slot) => {
			counter.slot = slot;
		});
		this.#rebuild();
	}
}

/** All values with their exact counts, as long as they fit into some memory. */
export class AllCounters extends Counters {
	readonly #limit: number;
	#used: number;

	constructor(keys: Keys, limit: number, used = 0) {
		super(keys);
		this.#limit = limit;
		this.#used = used;
	}

	/** Appends values that are in order already. `load` turns the key into the next one and gives its count. */
	fill(count: number, load: (i: number, key: Key) => number): void {
		const key = newKey();
		for (let i = 0; i < count; i++) {
			const times = load(i, key);
			this.push(key, times, 0);
		}
	}

	insert(key: Key, increment: Count, error: Count): void {
		if (this.increase(key, increment, error)) return;
		const size = this.keys.size(key);
		if (this.#used + size > this.#limit) fail("ARGUMENT_OUT_OF_BOUND", "top_k_exact reached maxium memory");
		this.#used += size;
		this.push(key, increment, error);
	}

	merge({ list }: AllCounters): void {
		for (let i = list.length - 1; i >= 0; i--) this.insert(list[i]!, list[i]!.count, list[i]!.error);
	}

	read(input: ByteReader): this {
		const size = input.varUInt();
		const key = newKey();
		for (let i = 0; i < size; i++) {
			this.keys.read(input, key);
			// numbers that are read do not count for the limit
			if (this.keys.areNumbers) this.push(key, readCount(input), readCount(input));
			else this.insert(key, readCount(input), readCount(input));
		}
		return this;
	}

	clone(): AllCounters {
		const copy = new AllCounters(this.keys, this.#limit, this.#used);
		copy.copyFrom(this);
		return copy;
	}
}

/** The most that a state may have when it is read. */
export const MOST_COUNTERS = 0xffffff;

/** Slots for the counts of values without a counter: the next power of 2 above 6 for each counter. */
const slotsFor = (capacity: number): number => 2 ** (capacity === 0 ? 0 : Math.floor(Math.log2(capacity * 6)) + 1);

/** Some values with counters, and rough counts for all the others ("space saving"). */
export class SomeCounters extends Counters {
	#capacity = 10;
	/** The number of slots, and what is in them. They only exist once something was put there. */
	#slots = slotsFor(10);
	#rest: Count[] | undefined;

	resize(capacity: number): void {
		if (capacity === this.#capacity) return;
		this.#capacity = capacity;
		this.#slots = slotsFor(capacity);
		if (this.#rest) this.#rest = Array.from({ length: this.#slots }, (_, i) => this.#rest![i] ?? 0);
	}

	insert(key: Key, increment: Count, error: Count): void {
		if (this.increase(key, increment, error)) return;
		const { list, keys } = this;
		if (list.length < this.#capacity) {
			this.push(key, increment, error);
			return;
		}
		const last = list[list.length - 1]!;
		let count = increment;
		let mistake = error;
		if (increment <= last.count) {
			this.#rest ??= new Array<Count>(this.#slots).fill(0);
			const rest = this.#rest;
			const mask = this.#slots - 1;
			const slot = keys.hash(key) & mask;
			count = plus(rest[slot]!, increment);
			if (count < last.count) {
				rest[slot] = count;
				return;
			}
			rest[keys.hash(last) & mask] = last.count;
			// the slot may have been the one of the value that goes
			count = plus(rest[slot]!, increment);
			mistake = plus(rest[slot]!, error);
		}
		this.map.delete(last.id);
		list.pop();
		this.push(key, count, mistake);
	}

	merge(other: SomeCounters): void {
		if (other.size === 0) return;
		const { list } = this;
		const own = list.length === this.#capacity ? list[list.length - 1]!.count : 0;
		const others = other.list.length === other.#capacity ? other.list[other.list.length - 1]!.count : 0;
		if (others > 0) {
			for (const counter of list) {
				counter.count = plus(counter.count, others);
				counter.error = plus(counter.error, others);
			}
		}
		for (let i = other.list.length - 1; i >= 0; i--) {
			const { id, low, top, count, error } = other.list[i]!;
			const counter = this.map.get(id);
			if (counter) {
				counter.count = plus(counter.count, minus(count, others));
				counter.error = plus(counter.error, minus(error, others));
			} else list.push({ id, low, top, slot: 0, count: plus(count, own), error: plus(error, own) });
		}
		this.settle(this.#capacity);
	}

	override write(output: ByteWriter): void {
		super.write(output);
		output.varUInt(this.#slots);
		if (this.#rest) for (const count of this.#rest) output.varUInt(count);
		else output.append(new Uint8Array(this.#slots));
	}

	/** Reads into an empty list. */
	read(input: ByteReader, name: string): this {
		const { areNumbers } = this.keys;
		const size = input.varUInt();
		if (!areNumbers) {
			if (size > MOST_COUNTERS) {
				fail("ARGUMENT_OUT_OF_BOUND", `Too large size (${size}) for aggregate function '${name}' state (maximum is ${MOST_COUNTERS})`);
			}
			// Proton takes the number of values for the capacity
			this.resize(size);
		}
		const key = newKey();
		for (let i = 0; i < size; i++) {
			this.keys.read(input, key);
			if (areNumbers) this.push(key, readCount(input), readCount(input));
			else this.insert(key, readCount(input), readCount(input));
		}
		const slots = input.varUInt();
		input.need(slots);
		// for texts there are slots already, and those that are read come after them
		const before = areNumbers ? 0 : this.#slots;
		this.#slots = before + slots;
		for (let i = 0; i < slots; i++) {
			const count = readCount(input);
			if (count === 0) continue;
			this.#rest ??= new Array<Count>(this.#slots).fill(0);
			this.#rest[before + i] = count;
		}
		return this;
	}

	clone(): SomeCounters {
		const copy = new SomeCounters(this.keys);
		copy.copyFrom(this);
		copy.#capacity = this.#capacity;
		copy.#slots = this.#slots;
		copy.#rest = this.#rest?.slice();
		return copy;
	}
}
