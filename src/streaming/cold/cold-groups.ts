import type { Column } from "../../columns/index.ts";
import { ByteReader, type ByteWriter } from "../../common/bytes.ts";
import { serializeKeys } from "../../processors/hash-table/packing.ts";
import { type ColdRows, type ColdRules, ColdStore } from "./cold-store.ts";
import { KeyRange } from "./key-range.ts";
import { Recency } from "./recency.ts";
import { HEADER, wordAt } from "./record-log.ts";

/** So many groups can be gone from memory and still have their numbers, at least. */
const FEW = 1024;

/** Marks groups that were seen already. */
const SEEN = 0xffffffff;

/** Writes what is known of a group, first the epoch or 0 if the group has not changed. Returns whether it has. */
type WriteGroup = (group: number, output: ByteWriter, epoch: number) => boolean;

/** Knows which groups are in memory, and keeps the others. */
export class ColdGroups {
	/** So many groups stay in memory. */
	readonly mostHot: number;
	readonly store: ColdStore;
	/** The groups in memory. */
	recency = new Recency();
	/** For each group in memory when it was saved, in seconds; 0 if it has changed since. */
	written = new Uint32Array(0);
	/** The number of the next result. What is written about a changed group has it, so that it does not count any more after the result. */
	epoch = 1;
	/** The addresses of groups that have changed since the last result. */
	changed: number[] = [];

	/** `onMove` is told when the record of a group gets another address, with what was written about the group. */
	constructor(rules: ColdRules, onMove?: (contents: ByteReader, address: number) => void) {
		this.mostHot = rules.mostHot;
		this.store = new ColdStore(rules, (bytes, at, address) => {
			const contents = new ByteReader(bytes, at + HEADER + wordAt(bytes, at + 12));
			if (onMove) onMove(contents, address);
			else if (contents.varUInt() === this.epoch) this.changed.push(address);
		});
	}

	/** So many groups are in memory without need. */
	get excess(): number {
		return this.recency.size - this.mostHot;
	}

	/** So many numbers can be left without a group. */
	get mostGaps(): number {
		return Math.max(FEW, this.mostHot / 2);
	}

	/** Makes room for so many groups. */
	reserve(size: number): void {
		this.recency.reserve(size);
		if (this.written.length < size) {
			const written = new Uint32Array(Math.max(size, 2 * this.written.length));
			written.set(this.written);
			this.written = written;
		}
	}

	/** Notes that the groups of rows are used and will change. Returns one row for each group that is not in memory. */
	touch(groups: Uint32Array, rows: number, size: number): Uint32Array {
		this.reserve(size);
		const { recency, written } = this;
		const missing: number[] = [];
		for (let row = 0; row < rows; row++) {
			const group = groups[row]!;
			if (recency.has(group)) {
				recency.touch(group);
				written[group] = 0;
			} else if (written[group] !== SEEN) {
				written[group] = SEEN;
				missing.push(row);
			}
		}
		for (const row of missing) written[groups[row]!] = 0;
		return Uint32Array.from(missing);
	}

	/** Whether RocksDB has already dropped the entry of a group that has not changed since. */
	isOver(group: number): boolean {
		const written = this.written[group]!;
		return written !== 0 && this.store.expiry.isOver(written);
	}

	/** Puts groups away that have left the memory. `onDone` is called with the address of each, or nothing if it is forgotten already. */
	putAway(
		groups: Uint32Array,
		keysOf: (groups: Uint32Array) => readonly Column[],
		write: WriteGroup,
		onDone?: (group: number, address: number | undefined) => void,
	): void {
		const { written } = this;
		const kept = groups.filter((group) => !this.isOver(group));
		const addresses = this.put(kept, keysOf(kept), (group) => written[group]!, write);
		let next = 0;
		for (const group of groups) {
			written[group] = 0;
			onDone?.(group, group === kept[next] ? addresses[next++] : undefined);
		}
	}

	/** Returns the addresses of the groups. `written` is 0 for those that have changed since they were written. */
	put(groups: Uint32Array, keys: readonly Column[], written: (group: number) => number, write: WriteGroup): Float64Array {
		const changed: number[] = [];
		const addresses = this.store.put(
			keys,
			groups.length,
			(row) => written(groups[row]!),
			(row, output) => {
				if (write(groups[row]!, output, this.epoch)) changed.push(row);
			},
		);
		for (const row of changed) this.changed.push(addresses[row]!);
		return addresses;
	}

	/** After a result: nothing has changed any more. */
	settle(): void {
		this.epoch++;
		this.changed = [];
	}

	/** Those of the groups here that have changed since the last result. */
	changedRows(): Generator<ColdRows> {
		return this.store.at(Float64Array.from(this.changed));
	}

	/** The groups that are in memory have got new numbers: `kept[i]` is now `i`. */
	renumber(kept: Uint32Array): void {
		const numbers = new Uint32Array(this.written.length);
		for (const [number, group] of kept.entries()) numbers[group] = number;
		this.written = kept.map((group) => this.written[group]!);
		const recency = new Recency();
		recency.reserve(kept.length);
		for (const group of this.recency.inOrder()) recency.touch(numbers[group]!);
		this.recency = recency;
	}

	/** What RocksDB does at a checkpoint: it has all that is in memory as well then, and a new file. */
	prepareToSave(keysOf: (groups: Uint32Array) => readonly Column[]): void {
		const { store, written } = this;
		const { time } = store.expiry;
		const changed = this.recency.inOrder().filter((group) => written[group] === 0);
		for (const group of changed) written[group] = time;
		const { length } = changed;
		store.expiry.flush(length > 0 ? KeyRange.of(serializeKeys(keysOf(changed), length), [...changed.keys()]) : undefined);
		store.dropOld();
	}
}
