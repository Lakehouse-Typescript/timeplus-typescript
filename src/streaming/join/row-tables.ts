import type { Column } from "../../columns/index.ts";
import { DbError } from "../../common/errors.ts";
import type { AsofInequality } from "../../processors/descriptions.ts";
import { NO_GROUP } from "../../processors/hash-table/key-table.ts";
import { NumberList } from "../../processors/join/right-rows.ts";
import { lowerBound, orderValues, SortedRows, upperBound } from "./order-values.ts";
import { NO_ROW } from "./row-store.ts";
import { type KeptRows, type Matches, type SearchedRows, SideTable, type TableShape } from "./side-table.ts";

/** Links that lead nowhere. */
const NONE = 0xffffffff;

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
		this.#last.extend(this.size - this.#last.length).fill(NONE);
		const last = this.#last.items;
		for (let row = 0; row < groups.length; row++) {
			const group = groups[row]!;
			if (last[group] !== NONE) this.store.unused++;
			last[group] = first + row;
		}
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

	protected rowsOf(group: number, rows: number[]): boolean {
		rows.push(this.#last.items[group]!);
		return false;
	}

	protected release(group: number): number {
		this.#last.items[group] = NONE;
		return 1;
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

	/** The rows in the order in which they came, which the lists cannot tell. Only tables that are all in memory are of this kind. */
	protected override needed(): KeptRows {
		return { rows: Int32Array.from({ length: this.store.rows }, (_, row) => row), groups: new Uint32Array(0), idle: 0 };
	}

	protected rowsOf(): never {
		throw new DbError("LOGICAL_ERROR", "The rows of a key cannot leave the memory alone");
	}

	protected release(): never {
		return this.rowsOf();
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
		const groups = this.find(searched, true);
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
			if (--counts[group]! === 0 && !this.#forgetsKeys) {
				idle[group] = row;
				continue;
			}
			store.unused++;
			if (counts[group] === 0) this.drop(group);
		}
	}

	protected rowsOf(group: number, rows: number[]): boolean {
		const idle = this.#idle.items[group]!;
		if (idle !== NONE) {
			rows.push(idle);
			return true;
		}
		const next = this.#next.items;
		for (let row = this.#heads.items[group]!; row !== NONE; row = next[row]!) rows.push(row);
		return false;
	}

	protected release(group: number): number {
		const count = this.#counts.items[group]! || 1;
		for (const list of [this.#heads, this.#tails, this.#idle]) list.items[group] = NONE;
		this.#counts.items[group] = 0;
		return count;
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
	protected groups: (SortedRows | undefined)[] = [];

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

	protected rowsOf(group: number, rows: number[]): boolean {
		for (const row of this.groups[group]!.rows) rows.push(row);
		return false;
	}

	protected release(group: number): number {
		const { length } = this.groups[group]!;
		this.groups[group] = undefined;
		return length;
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

	protected override link(first: number, groups: Uint32Array, columns: readonly Column[]): void {
		super.link(first, groups, columns);
		if (this.#versions === 0) for (const group of groups) this.drop(group);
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
