import type { Column } from "../../columns/index.ts";
import type { Header } from "../../common/block.ts";
import { DbError } from "../../common/errors.ts";
import type { AsofInequality } from "../../processors/descriptions.ts";
import { type JoinMethod, joinTable } from "../../processors/hash-table/choose.ts";
import { type KeyTable, NO_GROUP } from "../../processors/hash-table/key-table.ts";
import { joinKeys } from "../../processors/join/keys.ts";
import { NumberList } from "../../processors/join/right-rows.ts";
import { plainColumn } from "../../processors/plain-column.ts";
import type { DataType } from "../../types/index.ts";
import { lowerBound, orderValues, SortedRows, upperBound } from "./order-values.ts";
import { NO_ROW, RowStore, Selection } from "./row-store.ts";

/** Which rows of the side that comes in belong to which rows that are kept. */
export interface Matches {
	/** Nothing if each row that comes in is there once. */
	readonly own: Uint32Array | undefined;
	/** {@link NO_ROW} where nothing fits. */
	readonly other: Int32Array;
	/** For rows of several tables, the one that `other` is about. */
	readonly from?: Uint32Array;
	readonly count: number;
}

/** What rows are kept of one side of a join, and how they are found. */
export interface TableShape {
	readonly header: Header;
	/** Positions of the keys that have to be equal. */
	readonly keys: readonly number[];
	/** Types of the keys, neither nullable nor with dictionaries. */
	readonly keyTypes: readonly DataType[];
	readonly method: JoinMethod;
	/** Position of the key that has to be near, or within a range. */
	readonly order: number;
}

/** Keys of rows that come in. */
export interface SearchedRows {
	readonly rows: number;
	readonly keys: readonly Column[];
	/** Rows with a null in a key are marked with 1: they match nothing. */
	readonly nulls: Uint8Array | undefined;
	/** The key that has to be near, or within a range. */
	readonly order: Column | undefined;
}

/** Links that lead nowhere. */
const NONE = 0xffffffff;

/** The rows of one side of a join, kept to be found by later rows of the other side. */
export abstract class SideTable {
	readonly shape: TableShape;
	readonly store: RowStore;
	#keys: KeyTable | undefined;

	constructor(shape: TableShape) {
		this.shape = shape;
		this.store = new RowStore(shape.header.map(({ type }) => type));
	}

	get byteSize(): number {
		return this.store.byteSize + (this.#keys?.byteSize ?? 0) + this.linkSize;
	}

	/** Bytes that it takes to know which rows belong together. */
	protected abstract get linkSize(): number;

	/** Number of keys that have been there. Each key is a group of rows with a number of its own. */
	protected get size(): number {
		return this.#keys?.size ?? 0;
	}

	/** Adds rows. Those with a null in a key are left out, as nothing can match them. Marks those in `fresh` whose key was not there. */
	add(columns: readonly Column[], rows: number, fresh?: Uint8Array): void {
		const { nulls } = joinKeys(this.shape.keys.map((position) => columns[position]!));
		if (nulls) {
			const usable = Int32Array.from({ length: rows }, (_, row) => row).filter((row) => nulls[row] === 0);
			const marks = fresh && new Uint8Array(usable.length);
			const rest = columns.map((column) => column.gather(usable));
			this.#add(rest, usable.length, marks);
			if (marks) for (let i = 0; i < marks.length; i++) fresh[usable[i]!] = marks[i]!;
		} else this.#add(columns, rows, fresh);
		if (this.store.isSparse) this.#tidy();
	}

	#add(columns: readonly Column[], rows: number, fresh: Uint8Array | undefined): void {
		if (rows === 0) return;
		const groups = this.#group(columns, rows);
		this.link(this.store.add(columns, rows), groups, columns, fresh);
	}

	#group(columns: readonly Column[], rows: number): Uint32Array {
		const { keys: positions, method, keyTypes } = this.shape;
		const keys = joinKeys(positions.map((position) => columns[position]!)).columns.map(plainColumn);
		this.#keys ??= joinTable(method, keys, keyTypes);
		const groups = new Uint32Array(rows);
		this.#keys.insert(keys, rows, groups);
		return groups;
	}

	/** Takes note of new rows. */
	protected abstract link(first: number, groups: Uint32Array, columns: readonly Column[], fresh: Uint8Array | undefined): void;

	/** The group of each row, or {@link NO_GROUP}. */
	protected find({ keys, rows, nulls }: SearchedRows): Uint32Array {
		const groups = new Uint32Array(rows);
		if (!this.#keys) return groups.fill(NO_GROUP);
		this.#keys.find(keys.map(plainColumn), rows, groups, nulls);
		return groups;
	}

	/** Finds the rows that fit. With `keepsAll`, rows without any are in the result too. */
	abstract match(searched: SearchedRows, keepsAll: boolean): Matches;

	/** The rows that are still needed, in an order from which {@link relink} can restore everything. The last `idle` rows only keep a key. */
	protected abstract needed(): { rows: Int32Array; idle: number };

	/** Takes note of rows that {@link needed} has given. */
	protected relink(first: number, groups: Uint32Array, columns: readonly Column[], _idle: number): void {
		this.link(first, groups, columns, undefined);
	}

	protected abstract forget(): void;

	/** All that a saved state needs. */
	contents(): { columns: Column[]; rows: number; idle: number } {
		const { rows, idle } = this.needed();
		const selection = new Selection(this.store.types, [this.store], rows);
		return { columns: this.shape.header.map((_, i) => selection.column(i)), rows: rows.length, idle };
	}

	/** Takes over what {@link contents} has given. */
	restore(columns: readonly Column[], rows: number, idle: number): void {
		if (rows === 0) return;
		const groups = this.#group(columns, rows);
		this.relink(this.store.add(columns, rows), groups, columns, idle);
	}

	/** Throws away rows that are not needed any more. */
	#tidy(): void {
		const { columns, rows, idle } = this.contents();
		this.store.clear();
		this.#keys = undefined;
		this.forget();
		this.restore(columns, rows, idle);
	}
}

/** Only the last row of each key counts. */
export class LatestRows extends SideTable {
	#last = new NumberList();
	/** Finds the rows that have no partner, and not those that have one. */
	readonly #findsOthers: boolean;

	constructor(shape: TableShape, findsOthers: boolean) {
		super(shape);
		this.#findsOthers = findsOthers;
	}

	protected get linkSize(): number {
		return 4 * this.#last.length;
	}

	protected link(first: number, groups: Uint32Array): void {
		const added = this.size - this.#last.length;
		this.#last.extend(added);
		const last = this.#last.items;
		for (let row = 0; row < groups.length; row++) last[groups[row]!] = first + row;
		this.store.unused += groups.length - added;
	}

	match(searched: SearchedRows, keepsAll: boolean): Matches {
		const groups = this.find(searched);
		const { rows, nulls } = searched;
		const last = this.#last.items;
		const other = new Int32Array(rows);
		if (keepsAll && !this.#findsOthers) {
			for (let row = 0; row < rows; row++) other[row] = groups[row] === NO_GROUP ? NO_ROW : last[groups[row]!]!;
			return { own: undefined, other, count: rows };
		}
		const own = new Uint32Array(rows);
		let count = 0;
		for (let row = 0; row < rows; row++) {
			const group = groups[row]!;
			if ((group === NO_GROUP) !== this.#findsOthers || (this.#findsOthers && nulls?.[row])) continue;
			own[count] = row;
			other[count++] = this.#findsOthers ? NO_ROW : last[group]!;
		}
		return { own: own.subarray(0, count), other: other.subarray(0, count), count };
	}

	protected needed() {
		return { rows: Int32Array.from(this.#last.items), idle: 0 };
	}

	protected forget(): void {
		this.#last = new NumberList();
	}
}

/** Rows in each batch of a list of Proton. */
const BATCH = 7;
/** Numbers for each batch: the batch before it, how many rows it has, and the rows. */
const BATCH_SIZE = BATCH + 2;

/** All rows count, and none of them goes away. */
export class AllRows extends SideTable {
	/** For each key its first row, how many rows it has, and the last of its batches. */
	#first = new NumberList();
	#counts = new NumberList();
	#last = new NumberList();
	#batches = new NumberList();

	protected get linkSize(): number {
		return 4 * (3 * this.#first.length + this.#batches.length);
	}

	protected link(first: number, groups: Uint32Array): void {
		const added = this.size - this.#first.length;
		this.#first.extend(added);
		this.#counts.extend(added).fill(0);
		this.#last.extend(added).fill(NONE);
		const [firsts, counts, last] = [this.#first.items, this.#counts.items, this.#last.items];
		const batches = this.#batches;
		for (let row = 0; row < groups.length; row++) {
			const group = groups[row]!;
			const count = counts[group]!++;
			if (count === 0) {
				firsts[group] = first + row;
				continue;
			}
			const place = (count - 1) % BATCH;
			if (place === 0) {
				const at = batches.length;
				batches.extend(BATCH_SIZE)[0] = last[group]!;
				last[group] = at;
			}
			const batch = last[group]!;
			const { items } = batches;
			items[batch + 1] = place + 1;
			items[batch + 2 + place] = first + row;
		}
	}

	match(searched: SearchedRows, keepsAll: boolean): Matches {
		const groups = this.find(searched);
		const [firsts, counts, last, batches] = [this.#first.items, this.#counts.items, this.#last.items, this.#batches.items];
		let total = 0;
		for (const group of groups) total += group === NO_GROUP ? (keepsAll ? 1 : 0) : counts[group]!;
		const own = new Uint32Array(total);
		const other = new Int32Array(total);
		let at = 0;
		for (let row = 0; row < groups.length; row++) {
			const group = groups[row]!;
			if (group === NO_GROUP) {
				if (!keepsAll) continue;
				own[at] = row;
				other[at++] = NO_ROW;
				continue;
			}
			own[at] = row;
			other[at++] = firsts[group]!;
			// The first row of a list comes first, and then batches of rows, the last one first.
			for (let batch = last[group]!; batch !== NONE; batch = batches[batch]!) {
				const end = batch + 2 + batches[batch + 1]!;
				for (let place = batch + 2; place < end; place++) {
					own[at] = row;
					other[at++] = batches[place]!;
				}
			}
		}
		return { own, other, count: total };
	}

	protected needed() {
		return { rows: Int32Array.from({ length: this.store.rows }, (_, row) => row), idle: 0 };
	}

	protected forget(): void {
		this.#first = new NumberList();
		this.#counts = new NumberList();
		this.#last = new NumberList();
		this.#batches = new NumberList();
	}
}

/** All rows count until they are taken back one by one. */
export class ChangingRows extends SideTable {
	/** First and last row of each key. */
	#heads = new NumberList();
	#tails = new NumberList();
	#counts = new NumberList();
	/** For keys without rows that are still known: the row that has the key. */
	#idle = new NumberList();
	/** For each row the next and the previous one with the same key. */
	#next = new NumberList();
	#previous = new NumberList();
	/** A key without rows is as good as one that never was there. */
	readonly #forgetsKeys: boolean;

	constructor(shape: TableShape, forgetsKeys: boolean) {
		super(shape);
		this.#forgetsKeys = forgetsKeys;
	}

	protected get linkSize(): number {
		return 8 * (2 * this.#heads.length + this.#next.length);
	}

	protected link(first: number, groups: Uint32Array, _columns: readonly Column[], fresh: Uint8Array | undefined): void {
		const added = this.size - this.#heads.length;
		for (const list of [this.#heads, this.#tails, this.#idle]) list.extend(added).fill(NONE);
		this.#counts.extend(added).fill(0);
		this.#next.extend(groups.length).fill(NONE);
		this.#previous.extend(groups.length).fill(NONE);
		const [heads, tails, counts, idle] = [this.#heads.items, this.#tails.items, this.#counts.items, this.#idle.items];
		const [next, previous] = [this.#next.items, this.#previous.items];
		for (let i = 0; i < groups.length; i++) {
			const group = groups[i]!;
			const row = first + i;
			const tail = tails[group]!;
			tails[group] = row;
			counts[group]!++;
			if (tail !== NONE) {
				next[tail] = row;
				previous[row] = tail;
				continue;
			}
			heads[group] = row;
			if (idle[group] !== NONE) {
				idle[group] = NONE;
				this.store.unused++;
			} else if (fresh) fresh[i] = 1;
		}
	}

	match(searched: SearchedRows, keepsAll: boolean): Matches {
		const groups = this.find(searched);
		const [heads, counts, next] = [this.#heads.items, this.#counts.items, this.#next.items];
		let total = 0;
		for (const group of groups) total += (group === NO_GROUP ? 0 : counts[group]!) || (keepsAll ? 1 : 0);
		const own = new Uint32Array(total);
		const other = new Int32Array(total);
		let at = 0;
		for (let row = 0; row < groups.length; row++) {
			const group = groups[row]!;
			let place = group === NO_GROUP ? NONE : heads[group]!;
			if (place === NONE) {
				if (!keepsAll) continue;
				own[at] = row;
				other[at++] = NO_ROW;
				continue;
			}
			for (; place !== NONE; place = next[place]!) {
				own[at] = row;
				other[at++] = place;
			}
		}
		return { own, other, count: total };
	}

	/** Takes back one row for each of these rows, the first one that is the same in the columns at `compared`. */
	erase(columns: readonly Column[], searched: SearchedRows, compared: readonly number[]): void {
		const groups = this.find(searched);
		const [heads, tails, counts, idle] = [this.#heads.items, this.#tails.items, this.#counts.items, this.#idle.items];
		const [next, previous] = [this.#next.items, this.#previous.items];
		const { store } = this;
		for (let i = 0; i < searched.rows; i++) {
			if (searched.nulls?.[i]) continue;
			const group = groups[i]!;
			if (group === NO_GROUP || (this.#forgetsKeys && heads[group] === NONE)) {
				throw new DbError("INTERNAL_ERROR", "Existing key is not found in joined hash table");
			}
			let row = heads[group]!;
			let block = row === NONE ? undefined : store.block(row);
			for (; row !== NONE; row = next[row]!) {
				if (row < block!.first || row >= block!.end) block = store.block(row);
				const { columns: kept, first } = block!;
				if (compared.every((position) => columns[position]!.compare(i, kept[position]!, row - first, -1) === 0)) break;
			}
			if (row === NONE) throw new DbError("INTERNAL_ERROR", "Existing value is not found in joined hash table");
			const [before, after] = [previous[row]!, next[row]!];
			if (before === NONE) heads[group] = after;
			else next[before] = after;
			if (after === NONE) tails[group] = before;
			else previous[after] = before;
			if (--counts[group]! === 0 && !this.#forgetsKeys) idle[group] = row;
			else store.unused++;
		}
	}

	protected needed() {
		const rows: number[] = [];
		const idle: number[] = [];
		const [heads, next] = [this.#heads.items, this.#next.items];
		for (const [group, head] of heads.entries()) {
			for (let row = head; row !== NONE; row = next[row]!) rows.push(row);
			if (this.#idle.items[group] !== NONE) idle.push(this.#idle.items[group]!);
		}
		return { rows: Int32Array.from([...rows, ...idle]), idle: idle.length };
	}

	protected override relink(first: number, groups: Uint32Array, columns: readonly Column[], idle: number): void {
		this.link(first, groups, columns, undefined);
		for (let i = groups.length - idle; i < groups.length; i++) {
			const group = groups[i]!;
			this.#idle.items[group] = first + i;
			this.#heads.items[group] = NONE;
			this.#tails.items[group] = NONE;
			this.#counts.items[group] = 0;
		}
	}

	protected forget(): void {
		this.#heads = new NumberList();
		this.#tails = new NumberList();
		this.#counts = new NumberList();
		this.#idle = new NumberList();
		this.#next = new NumberList();
		this.#previous = new NumberList();
	}
}

/** Rows with the same key are in the order of another column. */
abstract class OrderedRows extends SideTable {
	protected groups: SortedRows[] = [];

	protected get linkSize(): number {
		return 16 * (this.store.rows - this.store.unused) + 64 * this.groups.length;
	}

	protected valuesOf(columns: readonly Column[]): ArrayLike<number | bigint> {
		return orderValues(columns[this.shape.order]!);
	}

	protected link(first: number, groups: Uint32Array, columns: readonly Column[]): void {
		const values = this.valuesOf(columns);
		for (let i = 0; i < groups.length; i++) this.insert((this.groups[groups[i]!] ??= new SortedRows()), values[i]!, first + i);
	}

	protected abstract insert(sorted: SortedRows, value: number | bigint, row: number): void;

	protected needed() {
		return { rows: Int32Array.from(this.groups.flatMap(({ rows }) => rows)), idle: 0 };
	}

	protected override relink(first: number, groups: Uint32Array, columns: readonly Column[]): void {
		const values = this.valuesOf(columns);
		for (let i = 0; i < groups.length; i++) (this.groups[groups[i]!] ??= new SortedRows()).push(values[i]!, first + i);
	}

	protected forget(): void {
		this.groups = [];
	}
}

/** Some versions of each key are kept, and the nearest one counts. */
export class NearestRows extends OrderedRows {
	readonly #inequality: AsofInequality;
	readonly #versions: number;

	constructor(shape: TableShape, inequality: AsofInequality, versions: number) {
		super(shape);
		this.#inequality = inequality;
		this.#versions = versions;
	}

	get #wantsLater(): boolean {
		return this.#inequality.startsWith("less");
	}

	protected insert(sorted: SortedRows, value: number | bigint, row: number): void {
		// Among rows with the same value the last one has to be found first.
		sorted.insert(this.#wantsLater ? lowerBound(sorted.values, value) : upperBound(sorted.values, value), value, row);
		if (sorted.length <= this.#versions) return;
		sorted.shift();
		this.store.unused++;
	}

	match(searched: SearchedRows, keepsAll: boolean): Matches {
		const groups = this.find(searched);
		const wanted = orderValues(searched.order!);
		const later = this.#wantsLater;
		const strict = !this.#inequality.endsWith("equals");
		const own = new Uint32Array(searched.rows);
		const other = new Int32Array(searched.rows);
		let count = 0;
		for (let row = 0; row < searched.rows; row++) {
			const sorted = groups[row] === NO_GROUP ? undefined : this.groups[groups[row]!];
			let found: number = NO_ROW;
			if (sorted) {
				const { values, rows } = sorted;
				const value = wanted[row]!;
				const place = later === strict ? upperBound(values, value) : lowerBound(values, value);
				found = rows[later ? place : place - 1] ?? NO_ROW;
			}
			if (found === NO_ROW && !keepsAll) continue;
			own[count] = row;
			other[count++] = found;
		}
		return { own: own.subarray(0, count), other: other.subarray(0, count), count };
	}
}

/** Rows that match all rows within a range around them. */
export class RowsInRange extends OrderedRows {
	protected insert(sorted: SortedRows, value: number | bigint, row: number): void {
		sorted.insert(upperBound(sorted.values, value), value, row);
	}

	/** The rows with the key of each searched row, in their order. */
	lists(searched: SearchedRows): (SortedRows | undefined)[] {
		return Array.from(this.find(searched), (group) => (group === NO_GROUP ? undefined : this.groups[group]));
	}

	match(): never {
		throw new DbError("LOGICAL_ERROR", "Rows within a range are looked up in several tables at once");
	}
}
