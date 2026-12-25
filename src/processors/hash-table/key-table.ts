import {
	type Column,
	ColumnFixedString,
	ColumnLowCardinality,
	ColumnNullable,
	ColumnString,
	type ColumnVector,
	concatColumns,
	StringBuilder,
} from "../../columns/index.ts";
import { sipHash128Into } from "../../common/hash/index.ts";
import { NearGroups } from "../../common/near-numbers.ts";
import type { DataType } from "../../types/index.ts";
import { type KeyCodes, keyCodes } from "./codes.ts";
import { betterBytesHash, betterHashOfWords4, betterHashOfWords8, bytesHash, crcOfWords4, crcOfWords8, firstWord } from "./hashes.ts";
import { APART, BytesMap, type Growth, NumberMap, type Places, WordsMap } from "./maps.ts";
import { numberWords, type PackedLayout, packKeys, serializeKeys } from "./packing.ts";
import { RecentStrings, StringMap } from "./strings-map.ts";

/** Stands in lists of groups for rows that have none. */
export const NO_GROUP = 0xffffffff;

/**
 * Numbers the different keys of rows from 0, as they come. Keys are the same if their bytes are, so `nan` is equal to itself. Columns
 * must not be constant.
 */
export abstract class KeyTable {
	/** Number of different keys. */
	size = 0;
	/** The first `added` numbers are the rows of the last {@link insert} that had new keys, in the order of their groups. */
	fresh = new Uint32Array(0);
	added = 0;

	/** Bytes of memory, approximately. */
	abstract get byteSize(): number;

	/** Writes the group of each row to `groups`. Rows that `skip` marks get {@link NO_GROUP}. Returns the number of new keys. */
	insert(columns: readonly Column[], rows: number, groups: Uint32Array, skip?: Uint8Array): number {
		if (this.fresh.length < rows) this.fresh = new Uint32Array(rows);
		this.added = 0;
		const codes = skip || this.isDirect ? undefined : keyCodes(columns, rows);
		if (codes) this.#takeCodes(columns, codes, rows, groups);
		else this.take(columns, rows, groups, skip);
		return this.added;
	}

	/** Looks for each key only once, by its first row. */
	#takeCodes(columns: readonly Column[], { places, firsts }: KeyCodes, rows: number, groups: Uint32Array): void {
		const count = firsts.length;
		const found = new Uint32Array(count);
		this.take(
			columns.map((column) => column.gather(firsts)),
			count,
			found,
			undefined,
		);
		for (let i = 0; i < this.added; i++) this.fresh[i] = firsts[this.fresh[i]!]!;
		for (let row = 0; row < rows; row++) groups[row] = found[places[row]!]!;
	}

	/** Keys lead to their groups without a search. */
	protected get isDirect(): boolean {
		return false;
	}

	protected abstract take(columns: readonly Column[], rows: number, groups: Uint32Array, skip: Uint8Array | undefined): void;

	/** Writes the group of each row to `groups`, or {@link NO_GROUP} if the key is not there or `skip` marks the row. */
	abstract find(columns: readonly Column[], rows: number, groups: Uint32Array, skip?: Uint8Array): void;

	/** Notes that the key of a row is new, which gives it the next number. */
	protected note(row: number): void {
		this.fresh[this.added++] = row;
		this.size++;
	}

	/** Writes the groups in the order in which Proton walks through its table. Returns the place after the last. */
	abstract walk(out: Uint32Array, at: number): number;

	order(): Uint32Array {
		const out = new Uint32Array(this.size);
		this.walk(out, 0);
		return out;
	}

	/** How Proton lets each of 256 tables grow that it keeps the keys in when there are many. Absent if it never splits this table. */
	get splitGrowth(): Growth | undefined {
		return undefined;
	}

	/** Tells which of these tables have the keys, and where. */
	places(_places: Places): void {}

	/** The first group of {@link walk} is that of null, which has no place in the table itself. */
	get hasNull(): boolean {
		return false;
	}

	/** Makes room for a number of keys that is known before. */
	reserve(_count: number): void {}

	/** Leaves out the next number, which is that of a key that is kept elsewhere. */
	leaveOut(): void {
		this.size++;
	}
}

/** Keys of one or two bytes: each value has its place. */
class SmallTable extends KeyTable {
	/** Number of the group plus one for each value. */
	readonly #places: Int32Array;
	readonly #values: (columns: readonly Column[], rows: number) => ArrayLike<number>;

	constructor(bits: 8 | 16, values: (columns: readonly Column[], rows: number) => ArrayLike<number>) {
		super();
		this.#places = new Int32Array(1 << bits);
		this.#values = values;
	}

	get byteSize(): number {
		return this.#places.byteLength;
	}

	protected override get isDirect(): boolean {
		return true;
	}

	protected take(columns: readonly Column[], rows: number, groups: Uint32Array, skip: Uint8Array | undefined): void {
		const values = this.#values(columns, rows);
		const places = this.#places;
		for (let row = 0; row < rows; row++) {
			if (skip !== undefined && skip[row] !== 0) {
				groups[row] = NO_GROUP;
				continue;
			}
			const value = values[row]!;
			if (places[value] === 0) {
				places[value] = this.size + 1;
				this.note(row);
			}
			groups[row] = places[value]! - 1;
		}
	}

	find(columns: readonly Column[], rows: number, groups: Uint32Array, skip?: Uint8Array): void {
		const values = this.#values(columns, rows);
		const places = this.#places;
		for (let row = 0; row < rows; row++) groups[row] = skip !== undefined && skip[row] !== 0 ? NO_GROUP : places[values[row]!]! - 1;
	}

	walk(out: Uint32Array, at: number): number {
		for (const place of this.#places) if (place !== 0) out[at++] = place - 1;
		return at;
	}
}

function smallValues([column]: readonly Column[]): ArrayLike<number> {
	const { data } = column as ColumnVector;
	return data.BYTES_PER_ELEMENT === 1
		? new Uint8Array(data.buffer, data.byteOffset, data.length)
		: new Uint16Array(data.buffer, data.byteOffset, data.length);
}

/** Keys that fit into 64 bits. */
class NumberTable extends KeyTable {
	readonly #better: boolean;
	readonly #words: (columns: readonly Column[], rows: number) => Int32Array;
	/** Absent as long as `#near` has all keys. */
	#map: NumberMap | undefined;
	/** The same keys, if they are close to each other. */
	#near: NearGroups | undefined;
	readonly #triesNear: boolean;
	/** How many rows were looked for in the map since the last key came. */
	#searched = 0;
	#expected = 0;

	/** With `triesNear`, keys go into the table of Proton only if they are too far from each other, or if their order is asked for. */
	constructor(words: (columns: readonly Column[], rows: number) => Int32Array, better = false, triesNear = false) {
		super();
		this.#better = better;
		this.#triesNear = triesNear;
		if (triesNear) this.#near = new NearGroups();
		else this.#map = new NumberMap("fast", better);
		this.#words = words;
	}

	get byteSize(): number {
		return (this.#map?.byteSize ?? 0) + (this.#near?.byteSize ?? 0);
	}

	#asMap(): NumberMap {
		if (!this.#map) {
			this.#map = new NumberMap("fast", this.#better);
			if (this.#expected > 0) this.#map.reserve(this.#expected);
			const map = this.#map;
			this.#near!.each(this.size, (key, group) => map.add(key, 0, group));
		}
		return this.#map;
	}

	protected take(columns: readonly Column[], rows: number, groups: Uint32Array, skip: Uint8Array | undefined): void {
		const words = this.#words(columns, rows);
		if (this.#near && !this.#map) {
			const added = this.#near.addAll(words, rows, groups, this.size, this.fresh, this.size, skip);
			if (added >= 0) {
				this.added = added;
				this.size += added;
				return;
			}
		}
		const map = this.#asMap();
		this.#near = undefined;
		this.#searched = 0;
		if (!skip) {
			this.added = map.addAll(words, rows, groups, this.size, this.fresh);
			this.size += this.added;
			return;
		}
		let lastLow = 0;
		let lastHigh = 0;
		let last = -1;
		for (let row = 0; row < rows; row++) {
			if (skip[row] !== 0) {
				groups[row] = NO_GROUP;
				continue;
			}
			const low = words[2 * row]!;
			const high = words[2 * row + 1]!;
			if (low !== lastLow || high !== lastHigh || last < 0) {
				last = map.add(low, high, this.size);
				if (last === this.size) this.note(row);
				lastLow = low;
				lastHigh = high;
			}
			groups[row] = last;
		}
	}

	find(columns: readonly Column[], rows: number, groups: Uint32Array, skip?: Uint8Array): void {
		const words = this.#words(columns, rows);
		if (this.#triesNear && !this.#near) {
			// Keys that came in any order can be close to each other all the same. It takes a while to find out.
			const before = this.#searched;
			this.#searched += rows;
			if (before < this.size && this.#searched >= this.size) {
				const { words, groups } = this.#asMap().entries();
				this.#near = NearGroups.of(words, groups);
			}
		}
		(this.#near ?? this.#asMap()).findAll(words, rows, groups);
		if (skip) for (let row = 0; row < rows; row++) if (skip[row] !== 0) groups[row] = NO_GROUP;
	}

	walk(out: Uint32Array, at: number): number {
		return this.#asMap().order(out, at);
	}

	override get splitGrowth(): Growth {
		return "split";
	}

	override places(places: Places): void {
		this.#asMap().places(places);
	}

	override reserve(count: number): void {
		this.#expected = Math.max(this.#expected, count);
		this.#map?.reserve(count);
	}
}

/** Keys that fit into 128 or 256 bits, or that are hashes of 128 bits. */
class WordsTable extends KeyTable {
	readonly #map: WordsMap;
	readonly #words: (columns: readonly Column[], rows: number) => Int32Array;

	constructor(map: WordsMap, words: (columns: readonly Column[], rows: number) => Int32Array) {
		super();
		this.#map = map;
		this.#words = words;
	}

	get byteSize(): number {
		return this.#map.byteSize;
	}

	protected take(columns: readonly Column[], rows: number, groups: Uint32Array, skip: Uint8Array | undefined): void {
		const words = this.#words(columns, rows);
		const map = this.#map;
		const { width } = map;
		for (let row = 0; row < rows; row++) {
			if (skip !== undefined && skip[row] !== 0) {
				groups[row] = NO_GROUP;
				continue;
			}
			const group = map.add(words, row * width, this.size);
			if (group === this.size) this.note(row);
			groups[row] = group;
		}
	}

	find(columns: readonly Column[], rows: number, groups: Uint32Array, skip?: Uint8Array): void {
		const words = this.#words(columns, rows);
		const map = this.#map;
		const { width } = map;
		for (let row = 0; row < rows; row++) groups[row] = skip !== undefined && skip[row] !== 0 ? NO_GROUP : map.find(words, row * width);
	}

	walk(out: Uint32Array, at: number): number {
		return this.#map.order(out, at);
	}

	override get splitGrowth(): Growth {
		return "split";
	}

	override places(places: Places): void {
		this.#map.places(places);
	}

	override reserve(count: number): void {
		this.#map.reserve(count);
	}
}

/** Several tables by length, one table, or one with a better hash. */
type StringTableKind = "string" | "bytes" | "better";

/** Keys that are strings, or that are written as strings. */
class BytesTable extends KeyTable {
	/** The string of each group. */
	readonly keys = new StringBuilder(64);
	readonly #map: BytesMap | StringMap;
	readonly #recent: RecentStrings;
	readonly #strings: (columns: readonly Column[], rows: number) => ColumnString;

	constructor(kind: StringTableKind, strings: (columns: readonly Column[], rows: number) => ColumnString) {
		super();
		if (kind === "string") this.#map = new StringMap(this.keys);
		else this.#map = new BytesMap(this.keys, "fast", kind === "better" ? betterBytesHash : bytesHash);
		this.#recent = new RecentStrings(this.keys);
		this.#strings = strings;
	}

	get byteSize(): number {
		return this.#map.byteSize + this.#recent.byteSize + this.keys.chars.length + this.keys.offsets.byteLength;
	}

	protected take(columns: readonly Column[], rows: number, groups: Uint32Array, skip: Uint8Array | undefined): void {
		const { offsets, chars } = this.#strings(columns, rows);
		const map = this.#map;
		const recent = this.#recent;
		const usesRecent = recent.prepare(chars, this.size);
		for (let row = 0; row < rows; row++) {
			if (skip !== undefined && skip[row] !== 0) {
				groups[row] = NO_GROUP;
				continue;
			}
			const start = offsets[row]!;
			const end = offsets[row + 1]!;
			if (usesRecent) {
				const known = recent.find(start, end);
				if (known >= 0) {
					groups[row] = known;
					continue;
				}
			}
			const group = map.add(chars, start, end, this.size);
			if (group === this.size) {
				this.keys.appendBytes(chars, start, end);
				this.note(row);
			}
			if (usesRecent) recent.keep(group);
			groups[row] = group;
		}
		recent.release();
	}

	find(columns: readonly Column[], rows: number, groups: Uint32Array, skip?: Uint8Array): void {
		const { offsets, chars } = this.#strings(columns, rows);
		const map = this.#map;
		for (let row = 0; row < rows; row++) {
			groups[row] = skip !== undefined && skip[row] !== 0 ? NO_GROUP : map.find(chars, offsets[row]!, offsets[row + 1]!);
		}
	}

	walk(out: Uint32Array, at: number): number {
		return this.#map.order(out, at);
	}

	override get splitGrowth(): Growth {
		return this.#map instanceof StringMap ? "smooth" : "split";
	}

	override places(places: Places): void {
		this.#map.places(places);
	}

	override reserve(count: number): void {
		if (this.#map instanceof BytesMap) this.#map.reserve(count);
	}

	override leaveOut(): void {
		super.leaveOut();
		this.keys.appendBytes(this.keys.chars, 0, 0);
	}
}

function stringValues([column]: readonly Column[], rows: number): ColumnString {
	if (!(column instanceof ColumnFixedString)) return column as ColumnString;
	const offsets = new Uint32Array(rows + 1);
	for (let row = 0; row <= rows; row++) offsets[row] = row * column.width;
	return new ColumnString(offsets, column.chars);
}

/** One nullable key: null has a group of its own, which comes first, and other keys are in a table for the type without null. */
class NullableTable extends KeyTable {
	readonly #inner: KeyTable;
	/** The group of null, or -1. */
	#null = -1;

	constructor(inner: KeyTable) {
		super();
		this.#inner = inner;
	}

	get byteSize(): number {
		return this.#inner.byteSize;
	}

	override get hasNull(): boolean {
		return this.#null >= 0;
	}

	#split([column]: readonly Column[], skip: Uint8Array | undefined): { nested: Column; nulls: Uint8Array | undefined } {
		if (!(column instanceof ColumnNullable)) return { nested: column!, nulls: skip };
		if (!skip) return { nested: column.nested, nulls: column.nulls };
		return { nested: column.nested, nulls: column.nulls.map((byte, row) => byte | skip[row]!) };
	}

	protected take(columns: readonly Column[], rows: number, groups: Uint32Array, skip: Uint8Array | undefined): void {
		const inner = this.#inner;
		const { nested, nulls } = this.#split(columns, skip);
		if (columns[0]!.isNullable && nulls) {
			for (let row = 0; row < rows && this.#null < 0; row++) {
				if (nulls[row] === 0 || (skip && skip[row] !== 0)) continue;
				this.#null = this.size;
				this.note(row);
				inner.leaveOut();
			}
		}
		inner.insert([nested], rows, groups, nulls);
		for (let i = 0; i < inner.added; i++) this.note(inner.fresh[i]!);
		this.#fillNulls(columns[0]!, rows, groups, nulls, skip);
	}

	#fillNulls(column: Column, rows: number, groups: Uint32Array, nulls: Uint8Array | undefined, skip: Uint8Array | undefined): void {
		if (!column.isNullable || !nulls || this.#null < 0) return;
		for (let row = 0; row < rows; row++) if (nulls[row] !== 0 && !(skip && skip[row] !== 0)) groups[row] = this.#null;
	}

	find(columns: readonly Column[], rows: number, groups: Uint32Array, skip?: Uint8Array): void {
		const { nested, nulls } = this.#split(columns, skip);
		this.#inner.find([nested], rows, groups, nulls);
		this.#fillNulls(columns[0]!, rows, groups, nulls, skip);
	}

	override get splitGrowth(): Growth | undefined {
		return this.#inner.splitGrowth;
	}

	override places(places: Places): void {
		this.#inner.places(places);
		if (this.#null < 0) return;
		places.hashes[this.#null] = 0;
		places.tables[this.#null] = APART.null;
	}

	walk(out: Uint32Array, at: number): number {
		if (this.#null >= 0) out[at++] = this.#null;
		// the inner table counts the group of null, but does not have it
		return this.#inner.walk(out, at);
	}
}

/** One key with a dictionary: only the values that the rows use are looked up. */
class DictionaryTable extends KeyTable {
	readonly #inner: KeyTable;
	#local = new Uint32Array(0);

	constructor(inner: KeyTable) {
		super();
		this.#inner = inner;
	}

	get byteSize(): number {
		return this.#inner.byteSize;
	}

	override get hasNull(): boolean {
		return this.#inner.hasNull;
	}

	protected override get isDirect(): boolean {
		return true;
	}

	/** Which values of the dictionary the rows use, in the order in which they come, and the first row of each. */
	#used(column: ColumnLowCardinality, rows: number, positions: Uint32Array, skip: Uint8Array | undefined) {
		const known = new Int32Array(column.dictionary.size);
		const used = new Uint32Array(Math.min(rows, known.length));
		const first = new Uint32Array(used.length);
		let count = 0;
		const { indexes } = column;
		for (let row = 0; row < rows; row++) {
			if (skip !== undefined && skip[row] !== 0) {
				positions[row] = NO_GROUP;
				continue;
			}
			const index = indexes[row]!;
			if (known[index] === 0) {
				used[count] = index;
				first[count] = row;
				known[index] = ++count;
			}
			positions[row] = known[index]! - 1;
		}
		return { values: column.dictionary.gather(used.subarray(0, count)), first, count };
	}

	#spread(rows: number, groups: Uint32Array): void {
		const local = this.#local;
		for (let row = 0; row < rows; row++) if (groups[row] !== NO_GROUP) groups[row] = local[groups[row]!]!;
	}

	protected take([column]: readonly Column[], rows: number, groups: Uint32Array, skip: Uint8Array | undefined): void {
		const { values, first, count } = this.#used(column as ColumnLowCardinality, rows, groups, skip);
		if (this.#local.length < count) this.#local = new Uint32Array(count * 2);
		const inner = this.#inner;
		inner.insert([values], count, this.#local);
		for (let i = 0; i < inner.added; i++) this.note(first[inner.fresh[i]!]!);
		this.#spread(rows, groups);
	}

	find([column]: readonly Column[], rows: number, groups: Uint32Array, skip?: Uint8Array): void {
		const { values, count } = this.#used(column as ColumnLowCardinality, rows, groups, skip);
		if (this.#local.length < count) this.#local = new Uint32Array(count * 2);
		this.#inner.find([values], count, this.#local);
		this.#spread(rows, groups);
	}

	override get splitGrowth(): Growth | undefined {
		return this.#inner.splitGrowth;
	}

	override places(places: Places): void {
		this.#inner.places(places);
	}

	walk(out: Uint32Array, at: number): number {
		return this.#inner.walk(out, at);
	}
}

/** The keys of all groups, kept as columns. */
export class KeyColumns {
	#parts: Column[][] = [];

	/** Takes the keys of new groups. */
	append(columns: readonly Column[], fresh: Uint32Array): void {
		if (fresh.length === 0) return;
		this.#parts.push(columns.map((column) => column.gather(fresh)));
		// many small parts are put together from time to time
		if (this.#parts.length === 64) this.#parts = [this.#join()];
	}

	#join(): Column[] {
		return this.#parts[0]!.map((_, i) => concatColumns(this.#parts.map((part) => part[i]!)));
	}

	get byteSize(): number {
		return this.#parts.reduce((sum, part) => part.reduce((bytes, column) => bytes + column.byteSize(), sum), 0);
	}

	/** The keys of all groups by number, or nothing if there are none. */
	get columns(): readonly Column[] | undefined {
		if (this.#parts.length === 0) return undefined;
		if (this.#parts.length > 1) this.#parts = [this.#join()];
		return this.#parts[0]!;
	}
}

/** Removes `low_cardinality` from columns that are looked up together. */
function plain(columns: readonly Column[]): Column[] {
	return columns.map((column) => (column instanceof ColumnLowCardinality ? column.decode() : column.full()));
}

export function packedTable(words: number, layout: Omit<PackedLayout, "words">, better = false): KeyTable {
	const pack = (columns: readonly Column[], rows: number) => packKeys(plain(columns), rows, { ...layout, words });
	if (words === 2) return new NumberTable(pack);
	const hash = words === 4 ? (better ? betterHashOfWords4 : crcOfWords4) : better ? betterHashOfWords8 : crcOfWords8;
	return new WordsTable(new WordsMap(words, hash), pack);
}

export function smallPackedTable(layout: Omit<PackedLayout, "words">): KeyTable {
	return new SmallTable(16, (columns, rows) => {
		const words = packKeys(columns, rows, { ...layout, words: 1 });
		const values = new Uint16Array(rows);
		for (let row = 0; row < rows; row++) values[row] = words[row]!;
		return values;
	});
}

/** One number of 1, 2, 4 or 8 bytes. */
export function numberTable(width: number, better = false, triesNear = false): KeyTable {
	if (width === 1 || width === 2) return new SmallTable(width === 1 ? 8 : 16, smallValues);
	return new NumberTable(([column]) => numberWords(column!), better, triesNear);
}

/** One string. The strings lie in the order of several tables, or of one. */
export function stringTable(kind: StringTableKind): KeyTable {
	return new BytesTable(kind, stringValues);
}

/** Any keys, written one after the other as bytes. */
export function serializedTable(types?: readonly DataType[], better = false): KeyTable {
	return new BytesTable(better ? "better" : "bytes", (columns, rows) => serializeKeys(columns, rows, types));
}

/** Any keys, by a hash of 128 bits. */
export function hashedTable(types?: readonly DataType[]): KeyTable {
	return new WordsTable(new WordsMap(4, firstWord), (columns, rows) => {
		const { offsets, chars } = serializeKeys(columns, rows, types);
		const words = new Int32Array(4 * rows);
		for (let row = 0; row < rows; row++) sipHash128Into(chars, offsets[row]!, offsets[row + 1]!, words, 4 * row);
		return words;
	});
}

export function nullableTable(inner: KeyTable): KeyTable {
	return new NullableTable(inner);
}

export function dictionaryTable(inner: KeyTable): KeyTable {
	return new DictionaryTable(inner);
}
