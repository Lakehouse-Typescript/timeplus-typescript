import type { Column } from "../../columns/index.ts";
import type { Header } from "../../common/block.ts";
import type { DataType } from "../../types/index.ts";
import { type JoinMethod, joinTable } from "../hash-table/choose.ts";
import { type KeyTable, NO_GROUP } from "../hash-table/key-table.ts";
import { plainColumn } from "../plain-column.ts";
import { concatRows } from "../sort/merge-runs.ts";

/** How many numbers a list has room for at first. */
const LEAST_ROOM = 1024;

/** Numbers that grow in number. */
export class NumberList {
	#items = new Uint32Array(LEAST_ROOM);
	length = 0;

	get items(): Uint32Array {
		return this.#items.subarray(0, this.length);
	}

	/** Makes room for more numbers and gives the place for them. */
	extend(count: number): Uint32Array {
		const end = this.length + count;
		if (end > this.#items.length) this.#grow(end);
		const place = this.#items.subarray(this.length, end);
		this.length = end;
		return place;
	}

	/** Bytes with the room for numbers that are still to come. */
	get byteSize(): number {
		return this.#items.byteLength;
	}

	push(value: number): void {
		if (this.length === this.#items.length) this.#grow(this.length + 1);
		this.#items[this.length++] = value;
	}

	/** Takes the last numbers out, and gives back the room if they needed much. */
	drop(count: number): void {
		this.length -= count;
		const least = Math.max(this.length, LEAST_ROOM);
		if (this.#items.length > 2 * least) this.#items = this.#items.slice(0, least);
	}

	#grow(size: number): void {
		const grown = new Uint32Array(Math.max(size, this.#items.length * 2));
		grown.set(this.#items);
		this.#items = grown;
	}
}

/** Rows of the right side of a join at one moment. The columns have one row more, with the default values. */
export interface StoredRows {
	readonly header: Header;
	readonly rows: number;
	readonly columns: readonly Column[];
}

/** All rows of the right side of a join, one after the other, and after them one with the default values. */
export class RightRows implements StoredRows {
	readonly header: Header;
	#blocks: { columns: readonly Column[] }[] = [];
	#columns: readonly Column[] | undefined;
	/** Without the last one. */
	rows = 0;
	byteSize = 0;

	constructor(header: Header) {
		this.header = header;
	}

	add(columns: readonly Column[], rows: number): void {
		if (rows === 0) return;
		if (this.#columns) {
			const { rows: before } = this;
			this.#blocks = before > 0 ? [{ columns: this.#columns.map((column) => column.slice(0, before)) }] : [];
			this.#columns = undefined;
		}
		const full = columns.map((column) => column.full());
		this.#blocks.push({ columns: full });
		this.rows += rows;
		for (const column of full) this.byteSize += column.byteSize();
	}

	/** Columns with one row more than {@link rows}. */
	get columns(): readonly Column[] {
		if (!this.#columns) {
			const last = { columns: this.header.map(({ type }) => type.fillers(1).full()) };
			this.#columns = this.#blocks.length > 0 ? concatRows([...this.#blocks, last]) : last.columns;
			this.#blocks = [];
		}
		return this.#columns;
	}

	/** Hands out the blocks as they came, and forgets them. Only before {@link columns} is asked for. */
	take(): readonly { readonly columns: readonly Column[] }[] {
		const blocks = this.#blocks;
		this.clear();
		return blocks;
	}

	/** The rows that are there now. */
	snapshot(): StoredRows {
		const { header, rows, columns } = this;
		return { header, rows, columns };
	}

	clear(): void {
		this.#blocks = [];
		this.#columns = undefined;
		this.rows = 0;
		this.byteSize = 0;
	}
}

/** Rows in each batch of a list of Proton. */
const BATCH = 7;

/** Finds the rows of the right side by key. */
export class KeyIndex {
	readonly method: JoinMethod;
	readonly #types: readonly DataType[];
	#table: KeyTable | undefined;
	/** The group of each row, or {@link NO_GROUP}. */
	readonly #groups = new NumberList();
	/** The row of each group that counts if there can be only one. */
	readonly #single = new NumberList();
	readonly #takesLast: boolean;
	readonly #expected: number;
	#lists: { starts: Uint32Array; rows: Uint32Array } | undefined;

	/** Room is made for so many keys as are `expected`. */
	constructor(method: JoinMethod, types: readonly DataType[], takesLast = false, expected = 0) {
		this.method = method;
		this.#types = types;
		this.#takesLast = takesLast;
		this.#expected = expected;
	}

	/** Number of different keys. */
	get size(): number {
		return this.#table?.size ?? 0;
	}

	get byteSize(): number {
		return (this.#table?.byteSize ?? 0) + this.#groups.byteSize + this.#single.byteSize;
	}

	/** Rows with 1 in `skip` can not be found. Returns the number of new keys. */
	insert(keys: readonly Column[], rows: number, skip: Uint8Array | undefined): number {
		const plain = keys.map(plainColumn);
		if (!this.#table) {
			this.#table = joinTable(this.method, plain, this.#types);
			this.#table.reserve(this.#expected);
		}
		this.#lists = undefined;
		const base = this.#groups.length;
		const groups = this.#groups.extend(rows);
		const added = this.#table.insert(plain, rows, groups, skip);
		const { fresh } = this.#table;
		const single = this.#single.extend(added);
		for (let i = 0; i < added; i++) single[i] = base + fresh[i]!;
		if (this.#takesLast) {
			const { items } = this.#single;
			for (let row = 0; row < rows; row++) if (groups[row] !== NO_GROUP) items[groups[row]!] = base + row;
		}
		return added;
	}

	/** Forgets the last rows, if none of them had a new key. */
	forget(rows: number): void {
		this.#groups.drop(rows);
	}

	/** Each row has a key that no other row has, so that the numbers of the groups are the numbers of the rows. */
	get unique(): boolean {
		return this.size === this.#groups.length;
	}

	/** Counts rows in that have no keys. */
	insertNone(rows: number): void {
		this.#groups.extend(rows).fill(NO_GROUP);
	}

	/** The group of each row of the left side, or {@link NO_GROUP}. */
	find(keys: readonly Column[], rows: number, skip: Uint8Array | undefined): Uint32Array {
		const groups = new Uint32Array(rows);
		if (!this.#table) return groups.fill(NO_GROUP);
		this.#table.find(keys.map(plainColumn), rows, groups, skip);
		return groups;
	}

	get single(): Uint32Array {
		return this.#single.items;
	}

	/** Like {@link single}, but later rows do not change it. */
	snapshot(): Uint32Array {
		return this.#takesLast ? this.single.slice() : this.single;
	}

	get groups(): Uint32Array {
		return this.#groups.items;
	}

	/** The rows of the group `g` are those from `starts[g]` up to `starts[g + 1]`. They are in the order in which Proton gives them. */
	get lists(): { starts: Uint32Array; rows: Uint32Array } {
		if (this.#lists) return this.#lists;
		const { size } = this;
		const groups = this.#groups.items;
		const starts = new Uint32Array(size + 1);
		for (const group of groups) if (group !== NO_GROUP) starts[group + 1]!++;
		for (let group = 0; group < size; group++) starts[group + 1]! += starts[group]!;
		const rows = new Uint32Array(starts[size]!);
		if (rows.length === size) {
			rows.set(this.#single.items);
			this.#lists = { starts, rows };
			return this.#lists;
		}
		const seen = new Uint32Array(size);
		for (let row = 0; row < groups.length; row++) {
			const group = groups[row]!;
			if (group === NO_GROUP) continue;
			const start = starts[group]!;
			rows[start + listPlace(seen[group]!++, starts[group + 1]! - start)] = row;
		}
		this.#lists = { starts, rows };
		return this.#lists;
	}

	/** Groups in the order of the table of Proton. */
	order(): Uint32Array {
		return this.#table?.order() ?? new Uint32Array(0);
	}
}

/** The first row of a list comes first, and then batches of rows, the last one first. */
function listPlace(index: number, count: number): number {
	if (index === 0 || count <= BATCH + 1) return index;
	const batch = Math.floor((index - 1) / BATCH);
	const batches = Math.ceil((count - 1) / BATCH);
	const within = (index - 1) % BATCH;
	if (batch === batches - 1) return 1 + within;
	const last = count - 1 - BATCH * (batches - 1);
	return 1 + last + BATCH * (batches - 2 - batch) + within;
}
