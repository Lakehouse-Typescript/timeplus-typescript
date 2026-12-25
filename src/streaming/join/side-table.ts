import type { Column } from "../../columns/index.ts";
import type { Header } from "../../common/block.ts";
import { type ByteReader, ByteWriter } from "../../common/bytes.ts";
import type { SavingSteps } from "../../processors/checkpoint.ts";
import { type JoinMethod, joinTable } from "../../processors/hash-table/choose.ts";
import { type KeyTable, NO_GROUP } from "../../processors/hash-table/key-table.ts";
import { serializeKeys } from "../../processors/hash-table/packing.ts";
import { joinKeys } from "../../processors/join/keys.ts";
import { plainColumn } from "../../processors/plain-column.ts";
import type { DataType } from "../../types/index.ts";
import { ColdGroups } from "../cold/cold-groups.ts";
import type { ColdRows, ColdRules } from "../cold/cold-store.ts";
import { RowFormat, type WriteRows } from "../cold/row-format.ts";
import { loadRows, RowStore, Selection, saveRows } from "./row-store.ts";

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
	/** The rows of keys that are not used for a while leave the memory, as those of the hybrid table of Proton do. */
	readonly cold?: ColdRules | undefined;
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

/** So many keys are written together. */
const KEYS_AT_ONCE = 2 ** 13;

/** Rows that belong to keys: `groups[i]` is the key of row `i`. The last `idle` ones only keep a key that has no rows now. */
export interface KeptRows {
	readonly rows: Int32Array;
	readonly groups: Uint32Array;
	readonly idle: number;
}

/** The rows of one side of a join, kept to be found by later rows of the other side. */
export abstract class SideTable {
	readonly shape: TableShape;
	readonly store: RowStore;
	#keys: KeyTable | undefined;
	/** Knows which keys are in memory, and keeps the others. */
	readonly #cold: ColdGroups | undefined;
	readonly #format: RowFormat | undefined;

	constructor(shape: TableShape) {
		this.shape = shape;
		this.store = new RowStore(shape.header.map(({ type }) => type));
		if (!shape.cold) return;
		this.#cold = new ColdGroups(shape.cold);
		this.#format = new RowFormat(this.store.types);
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
		const keys = this.#keysOf(columns);
		const groups = this.#group(keys, rows);
		if (this.#cold) {
			this.#warm(this.#cold, keys, groups, rows, undefined);
			this.#use(this.#cold, groups, true);
		}
		this.link(this.store.add(columns, rows), groups, columns, fresh);
	}

	#keysOf(columns: readonly Column[]): Column[] {
		return joinKeys(this.shape.keys.map((position) => columns[position]!)).columns.map(plainColumn);
	}

	#group(keys: readonly Column[], rows: number): Uint32Array {
		this.#keys ??= joinTable(this.shape.method, keys, this.shape.keyTypes);
		const groups = new Uint32Array(rows);
		this.#keys.insert(keys, rows, groups);
		return groups;
	}

	/** Brings those of some keys back that are not in memory. Returns whether there were any. */
	#warm(cold: ColdGroups, keys: readonly Column[], groups: Uint32Array, rows: number, nulls: Uint8Array | undefined): boolean {
		const { store, recency } = cold;
		if (store.size === 0) return false;
		const missing: number[] = [];
		for (let row = 0; row < rows; row++) {
			if (!recency.has(groups[row]!) && !nulls?.[row]) missing.push(row);
		}
		if (missing.length === 0) return false;
		const picked = Int32Array.from(missing);
		const wanted = keys.map((column) => column.gather(picked));
		const found = store.find(wanted, missing.length, true);
		this.#takeBack(cold, found);
		return found.size > 0;
	}

	/** Notes in which order keys were used. */
	#use(cold: ColdGroups, groups: Uint32Array, changes: boolean): void {
		cold.reserve(this.size);
		const { recency, written } = cold;
		for (const group of groups) {
			if (group === NO_GROUP) continue;
			recency.touch(group);
			if (changes) written[group] = 0;
		}
	}

	/** Puts the rows of keys back into memory. */
	#takeBack(cold: ColdGroups, found: ColdRows): void {
		if (found.size === 0) return;
		const groups = this.#group(found.keys(this.shape.keyTypes), found.size);
		cold.reserve(this.size);
		const { recency, written } = cold;
		// Keys without rows come last.
		const [inputs, idle]: ByteReader[][] = [[], []];
		const [counts, idleCounts]: number[][] = [[], []];
		const [owners, idleOwners]: number[][] = [[], []];
		for (let i = 0; i < found.size; i++) {
			const group = groups[i]!;
			// A key that was looked for twice was found twice.
			if (recency.has(group)) continue;
			recency.touch(group);
			written[group] = found.written[i]!;
			const contents = found.contents(i);
			const count = contents.varUInt();
			(count > 0 ? inputs! : idle!).push(contents);
			(count > 0 ? counts! : idleCounts!).push(count || 1);
			for (let row = count || 1; row > 0; row--) (count > 0 ? owners! : idleOwners!).push(group);
		}
		const numbers = Uint32Array.from([...owners!, ...idleOwners!]);
		const columns = this.#format!.read([...inputs!, ...idle!], [...counts!, ...idleCounts!]);
		this.relink(this.store.add(columns, numbers.length), numbers, columns, idleOwners!.length);
	}

	/** Moves the rows of keys out of memory that were not used for the longest time, if there are too many. */
	spill(): void {
		const cold = this.#cold;
		if (!cold || cold.excess <= 0) return;
		const oldest = cold.recency.takeOldest(cold.excess);
		let write: WriteKey = () => {};
		cold.putAway(
			oldest,
			(groups) => {
				const packed = this.#pack(groups);
				write = packed.write;
				return packed.keys;
			},
			(_group, output) => {
				write(output);
				return false;
			},
		);
		for (const group of oldest) this.store.unused += this.release(group);
		if (this.store.isSparse || this.size - cold.recency.size > cold.mostGaps) this.#tidy();
	}

	/** The keys of some groups, and what writes all that is known about one after the other. */
	#pack(groups: Uint32Array): { keys: readonly Column[]; write: WriteKey } {
		const rows: number[] = [];
		const ends: number[] = [];
		const idle = Array.from(groups, (group) => {
			const isIdle = this.rowsOf(group, rows);
			ends.push(rows.length);
			return isIdle;
		});
		const selection = new Selection(this.store.types, [this.store], Int32Array.from(rows));
		const columns = this.shape.header.map((_, i) => selection.column(i));
		const firsts = Uint32Array.from(ends, (_, i) => ends[i - 1] ?? 0);
		const writeRows: WriteRows = this.#format!.writer(columns, rows.length);
		let next = 0;
		const write: WriteKey = (output) => {
			const [start, end] = [firsts[next]!, ends[next]!];
			output.varUInt(idle[next++] ? 0 : end - start);
			writeRows(output, start, end);
		};
		return { keys: this.#keysOf(columns).map((column) => column.gather(firsts)), write };
	}

	/** Takes note of new rows. */
	protected abstract link(first: number, groups: Uint32Array, columns: readonly Column[], fresh: Uint8Array | undefined): void;

	/** The group of each row, or {@link NO_GROUP}. `changes` says that the rows of these keys are about to change. */
	protected find({ keys, rows, nulls }: SearchedRows, changes = false): Uint32Array {
		const groups = new Uint32Array(rows).fill(NO_GROUP);
		const plain = keys.map(plainColumn);
		const cold = this.#cold;
		this.#keys?.find(plain, rows, groups, nulls);
		if (!cold) return groups;
		if (this.#warm(cold, plain, groups, rows, nulls)) this.#keys!.find(plain, rows, groups, nulls);
		for (let row = 0; row < rows; row++) if (!cold.recency.has(groups[row]!)) groups[row] = NO_GROUP;
		this.#use(cold, groups, changes);
		return groups;
	}

	/** A key is not there any more. */
	protected drop(group: number): void {
		this.#cold?.recency.remove(group);
	}

	/** Finds the rows that fit. With `keepsAll`, rows without any are in the result too. */
	abstract match(searched: SearchedRows, keepsAll: boolean): Matches;

	/** Adds the rows of a key to a list. If it has none, that is the row that keeps the key, and the answer is true. */
	protected abstract rowsOf(group: number, rows: number[]): boolean;

	/** Forgets the rows of a key. Returns how many there were. */
	protected abstract release(group: number): number;

	/** The rows that are still needed, in an order from which {@link relink} can restore everything. */
	protected needed(): KeptRows {
		const { recency } = this.#cold ?? {};
		const [rows, idle, owners, idleOwners]: number[][] = [[], [], [], []];
		const own: number[] = [];
		for (let group = 0; group < this.size; group++) {
			if (recency && !recency.has(group)) continue;
			own.length = 0;
			const isIdle = this.rowsOf(group, own);
			for (const row of own) {
				(isIdle ? idle! : rows!).push(row);
				(isIdle ? idleOwners! : owners!).push(group);
			}
		}
		return { rows: Int32Array.from([...rows!, ...idle!]), groups: Uint32Array.from([...owners!, ...idleOwners!]), idle: idle!.length };
	}

	/** Takes note of rows that {@link needed} has given. */
	protected relink(first: number, groups: Uint32Array, columns: readonly Column[], _idle: number): void {
		this.link(first, groups, columns, undefined);
	}

	protected abstract forget(): void;

	#columnsOf({ rows }: KeptRows): Column[] {
		const selection = new Selection(this.store.types, [this.store], rows);
		return this.shape.header.map((_, i) => selection.column(i));
	}

	/** Takes rows as {@link needed} gives them. Returns the group of each. */
	#refill(columns: readonly Column[], rows: number, idle: number): Uint32Array {
		if (rows === 0) return new Uint32Array(0);
		const groups = this.#group(this.#keysOf(columns), rows);
		this.relink(this.store.add(columns, rows), groups, columns, idle);
		return groups;
	}

	/** Throws away rows that are not needed any more. */
	#tidy(): void {
		const kept = this.needed();
		const columns = this.#columnsOf(kept);
		this.store.clear();
		this.#keys = undefined;
		this.forget();
		const groups = this.#refill(columns, kept.rows.length, kept.idle);
		if (!this.#cold) return;
		const old = new Uint32Array(this.size);
		for (let row = 0; row < groups.length; row++) old[groups[row]!] = kept.groups[row]!;
		this.#cold.renumber(old);
	}

	*save(output: ByteWriter): SavingSteps {
		const cold = this.#cold;
		yield true;
		if (cold) {
			yield* this.#saveKeys(cold, output);
			return;
		}
		const kept = this.needed();
		saveRows(output, this.shape.header, this.#columnsOf(kept), kept.rows.length);
		output.varUInt(kept.idle);
	}

	/** Takes over what {@link save} has written. */
	load(input: ByteReader, version: number): void {
		input.turnOver();
		if (this.#cold && version > 1) this.#loadKeys(this.#cold, input);
		else {
			const { columns, rows } = loadRows(input, this.shape.header);
			this.restore(columns, rows, input.varUInt());
		}
	}

	/** Takes over all rows of a saved table. The last `idle` ones only keep a key that has no rows now. */
	restore(columns: readonly Column[], rows: number, idle: number): void {
		const groups = this.#refill(columns, rows, idle);
		if (this.#cold) this.#use(this.#cold, groups, true);
	}

	/** Writes each key with when it was written, and everything that is known about it. */
	*#saveKeys(cold: ColdGroups, output: ByteWriter): SavingSteps {
		const { store, recency } = cold;
		cold.prepareToSave((groups) => this.#pack(groups).keys);
		output.varUInt(recency.size + store.size);
		const hot = recency.inOrder().filter((group) => !cold.isOver(group));
		const scratch = new ByteWriter();
		for (let start = 0; start < hot.length; start += KEYS_AT_ONCE) {
			yield true;
			const groups = hot.subarray(start, start + KEYS_AT_ONCE);
			const { keys, write } = this.#pack(groups);
			const texts = serializeKeys(keys, groups.length);
			for (const [i, group] of groups.entries()) {
				scratch.clear();
				write(scratch);
				saveKey(output, cold.written[group]!, texts.bytesAt(i), scratch.view());
			}
		}
		for (const rows of store.all()) {
			yield true;
			for (let i = 0; i < rows.size; i++) {
				const contents = rows.contents(i);
				saveKey(output, rows.written[i]!, rows.keyBytes(i), contents.take(contents.remaining));
			}
		}
		output.u32(0);
		store.expiry.save(output);
	}

	#loadKeys(cold: ColdGroups, input: ByteReader): void {
		const isSmall = input.varUInt() <= cold.mostHot;
		for (;;) {
			input.turnOver();
			const written = input.u32();
			if (written === 0) break;
			const key = input.take(input.varUInt());
			cold.store.putBytes(written, key, input.take(input.varUInt()));
		}
		if (isSmall) this.#takeBack(cold, cold.store.takeAll());
		cold.store.expiry.load(input);
	}

	/** Lets go of files. */
	close(): void {
		this.#cold?.store.close();
	}
}

/** Writes all that is known about the next key. */
type WriteKey = (output: ByteWriter) => void;

function saveKey(output: ByteWriter, written: number, key: Uint8Array, contents: Uint8Array): void {
	output.u32(written);
	output.varUInt(key.length);
	output.append(key);
	output.varUInt(contents.length);
	output.append(contents);
}
