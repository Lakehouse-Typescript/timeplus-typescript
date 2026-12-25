import { type Column, type ColumnString, StringBuilder } from "../../columns/index.ts";
import { viewOf } from "../../common/hash/index.ts";
import { KeyTable, NO_GROUP } from "./key-table.ts";

/** Strings that are looked for together. */
const BATCH = 256;

/** Reads four bytes at a time. Only for this table: Proton has no hash like that. */
function quickHash(view: DataView, start: number, end: number): number {
	let hash = end - start;
	if (hash < 4) for (let i = start; i < end; i++) hash = (hash << 8) | view.getUint8(i);
	else {
		for (let i = start; i < end - 4; i += 4) {
			hash = Math.imul(hash ^ view.getInt32(i, true), 0x9e3779b1);
			hash ^= hash >>> 15;
		}
		hash ^= view.getInt32(end - 4, true);
	}
	hash = Math.imul(hash ^ (hash >>> 16), 0x85ebca6b);
	hash = Math.imul(hash ^ (hash >>> 13), 0xc2b2ae35);
	return hash ^ (hash >>> 16);
}

function isSame(a: DataView, from: number, b: DataView, start: number, size: number): boolean {
	if (size < 4) {
		for (let i = 0; i < size; i++) if (a.getUint8(from + i) !== b.getUint8(start + i)) return false;
		return true;
	}
	for (let i = 0; i < size - 4; i += 4) if (a.getInt32(from + i, true) !== b.getInt32(start + i, true)) return false;
	return a.getInt32(from + size - 4, true) === b.getInt32(start + size - 4, true);
}

/** Strings, or keys that are written as strings, where the order in the table of Proton does not matter. */
export class QuickStringTable extends KeyTable {
	/** The string of each group. */
	readonly #keys = new StringBuilder(64);
	readonly #strings: (columns: readonly Column[], rows: number) => ColumnString;
	/** The hash and the number of the group plus one. A cell whose number is 0 is empty. */
	#cells = new Int32Array(512);
	readonly #hashes = new Int32Array(BATCH);
	#viewed: Uint8Array | undefined;
	#view: DataView = new DataView(new ArrayBuffer(0));
	/** Something out of the cells that were read ahead, so that this is not left out as useless. */
	readAhead = 0;

	constructor(strings: (columns: readonly Column[], rows: number) => ColumnString) {
		super();
		this.#strings = strings;
	}

	get byteSize(): number {
		return this.#cells.byteLength + this.#keys.chars.length + this.#keys.offsets.byteLength;
	}

	/** Computes hashes, and reads the cells where the search begins: when they are needed they are in the cache of the processor. */
	#touch(view: DataView, offsets: Uint32Array, start: number, end: number): void {
		const hashes = this.#hashes;
		const cells = this.#cells;
		const mask = (cells.length >> 1) - 1;
		for (let row = start; row < end; row++) hashes[row - start] = quickHash(view, offsets[row]!, offsets[row + 1]!);
		let read = 0;
		for (let i = 0; i < end - start; i++) read ^= cells[2 * (hashes[i]! & mask)]!;
		this.readAhead = read;
	}

	/** Where the number of the group of a string is, or the place for it. */
	#seek(hash: number, view: DataView, start: number, size: number): number {
		const { offsets, chars } = this.#keys;
		const cells = this.#cells;
		const mask = (cells.length >> 1) - 1;
		for (let place = hash & mask; ; place = (place + 1) & mask) {
			const group = cells[2 * place + 1]! - 1;
			if (group < 0) return 2 * place + 1;
			if (cells[2 * place] !== hash) continue;
			const from = offsets[group]!;
			if (offsets[group + 1]! - from === size && isSame(this.#viewOfKeys(chars), from, view, start, size)) return 2 * place + 1;
		}
	}

	#viewOfKeys(chars: Uint8Array): DataView {
		if (chars !== this.#viewed) {
			this.#viewed = chars;
			this.#view = new DataView(chars.buffer, chars.byteOffset, chars.byteLength);
		}
		return this.#view;
	}

	protected take(columns: readonly Column[], rows: number, groups: Uint32Array, skip: Uint8Array | undefined): void {
		const { offsets, chars } = this.#strings(columns, rows);
		const view = viewOf(chars);
		const hashes = this.#hashes;
		for (let start = 0; start < rows; start += BATCH) {
			const end = Math.min(rows, start + BATCH);
			while (4 * (this.size + end - start) > this.#cells.length) this.#grow();
			this.#touch(view, offsets, start, end);
			for (let row = start; row < end; row++) {
				if (skip !== undefined && skip[row] !== 0) {
					groups[row] = NO_GROUP;
					continue;
				}
				const hash = hashes[row - start]!;
				const at = this.#seek(hash, view, offsets[row]!, offsets[row + 1]! - offsets[row]!);
				if (this.#cells[at] === 0) {
					this.#keys.appendBytes(chars, offsets[row], offsets[row + 1]);
					this.note(row);
					this.#cells[at - 1] = hash;
					this.#cells[at] = this.size;
				}
				groups[row] = this.#cells[at]! - 1;
			}
		}
	}

	#grow(): void {
		const old = this.#cells;
		const cells = new Int32Array(4 * old.length);
		const mask = (cells.length >> 1) - 1;
		for (let i = 0; i < old.length; i += 2) {
			if (old[i + 1] === 0) continue;
			let place = old[i]! & mask;
			while (cells[2 * place + 1] !== 0) place = (place + 1) & mask;
			cells[2 * place] = old[i]!;
			cells[2 * place + 1] = old[i + 1]!;
		}
		this.#cells = cells;
	}

	find(columns: readonly Column[], rows: number, groups: Uint32Array, skip?: Uint8Array): void {
		const { offsets, chars } = this.#strings(columns, rows);
		const view = viewOf(chars);
		const hashes = this.#hashes;
		for (let start = 0; start < rows; start += BATCH) {
			const end = Math.min(rows, start + BATCH);
			this.#touch(view, offsets, start, end);
			for (let row = start; row < end; row++) {
				const from = offsets[row]!;
				const isSkipped = skip !== undefined && skip[row] !== 0;
				groups[row] = isSkipped ? NO_GROUP : this.#cells[this.#seek(hashes[row - start]!, view, from, offsets[row + 1]! - from)]! - 1;
			}
		}
	}

	walk(out: Uint32Array, at: number): number {
		for (let group = 0; group < this.size; group++) out[at++] = group;
		return at;
	}

	override leaveOut(): void {
		super.leaveOut();
		this.#keys.appendBytes(this.#keys.chars, 0, 0);
	}
}
