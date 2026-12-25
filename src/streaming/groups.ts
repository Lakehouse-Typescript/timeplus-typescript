import { type AggregateFunction, createGroups, type GroupedStates } from "../aggregates/aggregate-function.ts";
import { checkNoneRemoved } from "../aggregates/support.ts";
import { type Column, ColumnConst } from "../columns/index.ts";
import type { ByteReader, ByteWriter } from "../common/bytes.ts";
import { streamingTable } from "../processors/hash-table/choose.ts";
import { KeyColumns, type KeyTable, NO_GROUP } from "../processors/hash-table/key-table.ts";
import type { DataType } from "../types/index.ts";
import type { SavedLayout } from "./saved-layout.ts";
import { loadColumn, saveColumn } from "./state-columns.ts";

/** What all {@link Groups} of a query have in common. */
export interface GroupLayout {
	/** Without those of the window. */
	readonly keyTypes: readonly DataType[];
	/** Types of `window_start` and `window_end`, as far as they are keys. They stand before the other keys. */
	readonly windowTypes: readonly DataType[];
	readonly functions: readonly AggregateFunction[];
	/** `updates` remembers which groups have changed since the last result, `retractions` also what they were before. */
	readonly tracking: "none" | "updates" | "retractions";
	/** Count the rows of each group, to know which have none left. `retractions` need it. */
	readonly counts: boolean;
	/** At most so many rows and one more go into a chunk. */
	readonly maxBlockSize: number;
	/** The keys only keep groups apart, and are not among the columns of results. */
	readonly hidesKeys?: boolean;
}

/** Rows whose keys and arguments were taken out of a chunk. */
export interface GroupRows {
	/** Without constants. */
	readonly keys: readonly Column[];
	/** Without constants and dictionaries, for each function. */
	readonly args: readonly (readonly Column[])[];
	readonly rows: number;
	/** -1 for rows that are taken back. */
	readonly delta: Int8Array | undefined;
}

let scratch = new Uint32Array(0);

function grown<T extends Uint8Array | Uint32Array | Int32Array>(array: T, size: number): T {
	if (array.length >= size) return array;
	const larger = new (array.constructor as new (length: number) => T)(Math.max(size, array.length * 2, 16));
	larger.set(array);
	return larger;
}

function countUp(count: number): Uint32Array {
	const numbers = new Uint32Array(count);
	for (let i = 0; i < count; i++) numbers[i] = i;
	return numbers;
}

/** Rows grouped by keys, all of them or those of a window or of a piece of one, with the states of the aggregate functions. */
export class Groups {
	readonly #layout: GroupLayout;
	readonly #table: KeyTable | undefined;
	readonly #keys = new KeyColumns();
	readonly #states: readonly GroupedStates[];
	/** The values of `window_start` and `window_end`, one row each. */
	readonly #window: readonly Column[];
	/** Has the keys together with those of the window, which is what Proton orders the groups by. Filled when an order is wanted. */
	#ordered: KeyTable | undefined;
	/** For each group: it was changed since the last result. */
	#isChanged = new Uint8Array(0);
	/** Changed groups in the order of their first change. */
	#changed = new Uint32Array(0);
	#changes = 0;
	/** Whether {@link #previous} is kept. */
	#keepsPrevious = false;
	/** For changed groups the states of the last result. */
	#previous: readonly GroupedStates[] | undefined;
	/** Number of rows of each group, now and at the last result. */
	#counts = new Int32Array(0);
	#previousCounts = new Int32Array(0);
	#size = 0;

	constructor(layout: GroupLayout, window: readonly Column[] = []) {
		this.#layout = layout;
		this.#window = window;
		this.#table = layout.keyTypes.length > 0 ? streamingTable(layout.keyTypes) : undefined;
		this.#states = layout.functions.map(createGroups);
	}

	/** Number of groups. Without keys there is one as soon as there are rows. */
	get size(): number {
		return this.#size;
	}

	get keepsPrevious(): boolean {
		return this.#keepsPrevious;
	}

	/** From now on the states of groups are copied before they change. */
	keepPrevious(): void {
		this.#keepsPrevious = true;
	}

	/** Finds the groups of rows, and makes new ones. The array is used again by the next call. */
	#find({ keys, rows }: GroupRows): Uint32Array {
		if (scratch.length < rows) scratch = new Uint32Array(rows);
		const table = this.#table!;
		if (table.insert(keys, rows, scratch) > 0) {
			this.#keys.append(keys, table.fresh.subarray(0, table.added));
			this.#grow(table.size);
		}
		return scratch;
	}

	#grow(size: number): void {
		this.#size = size;
		for (const states of this.#states) states.ensure(size);
		if (this.#layout.counts) this.#counts = grown(this.#counts, size);
		if (this.#layout.tracking === "none") return;
		this.#isChanged = grown(this.#isChanged, size);
		this.#changed = grown(this.#changed, size);
	}

	add(input: GroupRows): void {
		const { args, rows, delta } = input;
		if (rows === 0) return;
		if (!this.#table) {
			if (this.#size === 0) this.#grow(1);
			this.#note(undefined, rows, delta);
			const isWindow = this.#window.length > 0;
			for (const [i, states] of this.#states.entries()) {
				// Functions of users can see that the window is a key as well.
				if (isWindow && this.#layout.functions[i]!.isUserDefined) states.add(new Uint32Array(rows), args[i]!, 0, rows, delta);
				else states.addToOne(0, args[i]!, 0, rows, delta);
			}
			return;
		}
		const groups = this.#find(input);
		this.#note(groups, rows, delta);
		for (const [i, states] of this.#states.entries()) states.add(groups, args[i]!, 0, rows, delta);
	}

	/** Takes rows in one by one, and gives the keys and results after each of them. */
	addEach(input: GroupRows): Column[] {
		const { keys, args, rows, delta } = input;
		const groups = this.#table ? this.#find(input) : new Uint32Array(rows);
		if (this.#size === 0 && rows > 0) this.#grow(1);
		const results = this.#layout.functions.map((call, i) => {
			if (delta && call.negatesOnlyBlocks) checkNoneRemoved(call.name, delta, 0, rows);
			const output = call.resultType.builder(rows);
			const states = this.#states[i]!;
			for (let row = 0; row < rows; row++) {
				states.add(groups, args[i]!, row, row + 1, delta);
				call.result(states.get(groups[row]!), output);
			}
			return output.finish();
		});
		return [...keys, ...results];
	}

	/** Remembers which groups are about to change. */
	#note(groups: Uint32Array | undefined, rows: number, delta: Int8Array | undefined): void {
		const { tracking, counts: isCounted } = this.#layout;
		if (tracking !== "none") {
			const isChanged = this.#isChanged;
			const before = this.#changes;
			let changes = before;
			for (let row = 0; row < (groups ? rows : 1); row++) {
				const group = groups ? groups[row]! : 0;
				if (isChanged[group] !== 0) continue;
				isChanged[group] = 1;
				this.#changed[changes++] = group;
			}
			this.#changes = changes;
			if (this.#keepsPrevious) this.#copy(this.#changed.subarray(before, changes));
		}
		if (!isCounted) return;
		const counts = this.#counts;
		for (let row = 0; row < rows; row++) counts[groups ? groups[row]! : 0]! += delta ? delta[row]! : 1;
	}

	#copy(groups: Uint32Array): void {
		this.#previous ??= this.#layout.functions.map(createGroups);
		this.#previousCounts = grown(this.#previousCounts, this.#size);
		for (const group of groups) this.#previousCounts[group] = this.#counts[group]!;
		for (const [i, states] of this.#previous.entries()) {
			states.ensure(this.#size);
			for (const group of groups) {
				states.reset(group);
				// Without rows it is a new state, which has no value for `max` of nulls where the old one still has 0.
				if (this.#counts[group] !== 0) states.merge(group, this.#states[i]!.get(group));
			}
		}
	}

	/** Finds groups of others by their keys, or by their window if they have none, and makes those that are new. */
	#findOf(others: Groups, picked: Uint32Array): Uint32Array | undefined {
		const rows = picked.length;
		if (rows === 0) return undefined;
		if (this.#table)
			return this.#find({ keys: others.#table ? others.#keysOf(picked) : others.#windowOf(rows), args: [], rows, delta: undefined });
		if (this.#size === 0) this.#grow(1);
		return undefined;
	}

	/** Makes the same groups as others have, without what is in them. */
	addKeysOf(others: Groups, picked: Uint32Array): void {
		this.#findOf(others, picked);
	}

	/** Takes some groups of others in. Their window does not count any more, as they become a part of a larger one. */
	merge(others: Groups, picked: Uint32Array): void {
		const groups = this.#findOf(others, picked);
		for (let row = 0; row < picked.length; row++) this.mergeOne(groups ? groups[row]! : 0, others, picked[row]!, false);
	}

	/** Takes in what others know about the groups that are here; or, with `previous`, what they knew at the last result. */
	mergeKnown(others: Groups, previous = false): void {
		for (const [group, own] of others.numbersOf(this).entries()) if (own !== NO_GROUP) this.mergeOne(group, others, own, previous);
	}

	/** For each group of others the number of the group with the same keys here, or {@link NO_GROUP}. */
	numbersOf(others: Groups): Uint32Array {
		const size = others.#size;
		const numbers = new Uint32Array(size);
		if (this.#size === 0) return numbers.fill(NO_GROUP);
		if (this.#table && size > 0) this.#table.find(others.#keysOf(countUp(size)), size, numbers);
		return numbers;
	}

	mergeOne(group: number, others: Groups, other: number, previous: boolean): void {
		// Groups without changes are still what they were.
		const isOld = previous && others.hasOld(other);
		const from = isOld ? others.#previous! : others.#states;
		for (const [i, states] of this.#states.entries()) states.merge(group, from[i]!.get(other));
		if (this.#layout.counts) this.#counts[group]! += (isOld ? others.#previousCounts : others.#counts)[other]!;
	}

	/** Whether the state of the last result was kept for a group, as it has changed since. */
	hasOld(group: number): boolean {
		return this.#keepsPrevious && this.#isChanged[group] !== 0;
	}

	#keysOf(groups: Uint32Array): Column[] {
		return this.#table ? this.#keys.columns!.map((column) => column.gather(groups)) : [];
	}

	/** The window of all groups as columns. */
	#windowOf(rows: number): Column[] {
		return this.#window.map((value) => new ColumnConst(value, rows).full());
	}

	/** All groups in the order in which Proton gives them. */
	order(): Uint32Array {
		if (this.#size === 0) return new Uint32Array(0);
		const table = this.#table;
		if (!table) return new Uint32Array(1);
		const { windowTypes } = this.#layout;
		if (windowTypes.length === 0) return table.order();
		this.#ordered ??= streamingTable([...windowTypes, ...this.#layout.keyTypes]);
		const known = this.#ordered.size;
		if (known < this.#size) {
			const rows = this.#size - known;
			const keys = this.#keys.columns!.map((column) => column.slice(known, this.#size));
			this.#ordered.insert([...this.#windowOf(rows), ...keys], rows, new Uint32Array(rows));
		}
		return this.#ordered.order();
	}

	/** Changed groups in the order in which Proton gives them. */
	changedInOrder(): Uint32Array {
		return this.#changes === 0 ? new Uint32Array(0) : this.order().filter((group) => this.#isChanged[group] !== 0);
	}

	/** Changed groups in the order of their first change. */
	changedInTurn(): Uint32Array {
		return this.#changed.slice(0, this.#changes);
	}

	/** Some groups in the order in which they would lie in a new table that has nothing else. */
	inNewTable(groups: Uint32Array): Uint32Array {
		if (!this.#table || groups.length < 2) return groups;
		const { keyTypes, windowTypes } = this.#layout;
		const table = streamingTable([...windowTypes, ...keyTypes]);
		table.insert([...this.#windowOf(groups.length), ...this.#keysOf(groups)], groups.length, new Uint32Array(groups.length));
		return table.order().map((i) => groups[i]!);
	}

	get hasChanges(): boolean {
		return this.#changes > 0;
	}

	/** Groups that still have rows. */
	filled(groups: Uint32Array): Uint32Array {
		return groups.filter((group) => this.#counts[group]! > 0);
	}

	/** Groups that had rows at the last result. */
	filledBefore(groups: Uint32Array): Uint32Array {
		return this.#previous ? groups.filter((group) => this.#previousCounts[group]! > 0) : new Uint32Array(0);
	}

	/** Whether the states of the last result are known. */
	get hasPrevious(): boolean {
		return this.#previous !== undefined;
	}

	/** After a result: nothing has changed any more. */
	settle(): void {
		for (let i = 0; i < this.#changes; i++) this.#isChanged[this.#changed[i]!] = 0;
		this.#changes = 0;
	}

	/** Keys, without those of the window, and results of some groups; or the results that they had before they changed. */
	columns(groups: Uint32Array, previous = false): Column[] {
		const states = previous ? this.#previous! : this.#states;
		return [...(this.#layout.hidesKeys ? [] : this.#keysOf(groups)), ...states.map((own) => own.results(groups))];
	}

	/**
	 * For functions that say themselves when they give results: each group as often as it has results, with all of them. `size` tells how
	 * many results the state of a group has.
	 */
	columnsOfEach(groups: Uint32Array, sizeOf: (state: unknown) => number): { columns: Column[]; rows: number } {
		const states = this.#states[0]!;
		const repeated: number[] = [];
		const ready = groups.filter((group) => {
			const size = sizeOf(states.get(group));
			for (let i = 0; i < size; i++) repeated.push(group);
			return size > 0;
		});
		return { columns: [...this.#keysOf(Uint32Array.from(repeated)), states.results(ready)], rows: repeated.length };
	}

	/** Splits groups into the pieces that make one chunk each. */
	*pieces(groups: Uint32Array): Generator<Uint32Array> {
		const step = Math.min(this.#layout.maxBlockSize, this.#size) + 1;
		for (let start = 0; start < groups.length; start += step) yield groups.subarray(start, start + step);
	}

	/** Yields now and then, so that others have a turn. */
	*save(output: ByteWriter): Generator<void> {
		const { keyTypes, functions, tracking, counts } = this.#layout;
		const size = this.#size;
		output.varUInt(size);
		if (size === 0) return;
		for (const [i, type] of keyTypes.entries()) {
			saveColumn(output, type, this.#keys.columns![i]!);
			yield;
		}
		const all = countUp(size);
		yield* saveStates(output, functions, this.#states, all);
		if (counts) for (const group of all) output.i32(this.#counts[group]!);
		if (tracking === "none") return;
		const changed = this.changedInTurn();
		output.varUInt(changed.length);
		for (const group of changed) output.varUInt(group);
		if (tracking !== "retractions") return;
		output.u8(this.#keepsPrevious ? 1 : 0);
		output.u8(this.#previous ? 1 : 0);
		if (!this.#previous) return;
		for (const group of changed) output.i32(this.#previousCounts[group]!);
		yield* saveStates(output, functions, this.#previous, changed);
	}

	/** Fills new groups with what {@link save} has written; `saved` tells how the groups were then. */
	load(input: ByteReader, saved: SavedLayout): void {
		const { keyTypes, functions, counts } = this.#layout;
		const { tracking } = saved;
		const known = functions.slice(0, saved.functions);
		const size = input.varUInt();
		if (size === 0) return;
		if (this.#table) {
			const keys = keyTypes.map((type) => loadColumn(input, type, size));
			this.#find({ keys, args: [], rows: size, delta: undefined });
		} else this.#grow(1);
		const all = countUp(size);
		loadStates(input, known, this.#states, all);
		if (counts) for (const group of all) this.#counts[group] = input.i32();
		if (tracking === "none") return;
		this.#changes = input.varUInt();
		for (let i = 0; i < this.#changes; i++) this.#isChanged[(this.#changed[i] = input.varUInt())] = 1;
		if (tracking !== "retractions") return;
		this.#keepsPrevious = input.u8() === 1;
		if (input.u8() === 0) return;
		const changed = this.changedInTurn();
		this.#previousCounts = new Int32Array(size);
		for (const group of changed) this.#previousCounts[group] = input.i32();
		this.#previous = functions.map(createGroups);
		for (const states of this.#previous) states.ensure(size);
		loadStates(input, known, this.#previous, changed);
	}
}

function* saveStates(
	output: ByteWriter,
	functions: readonly AggregateFunction[],
	states: readonly GroupedStates[],
	groups: Uint32Array,
): Generator<void> {
	for (const [i, call] of functions.entries()) {
		const own = states[i]!;
		for (let at = 0; at < groups.length; at++) {
			call.serialize(own.get(groups[at]!), output);
			if (at % 1024 === 1023) yield;
		}
	}
}

export function restoreState(states: GroupedStates, group: number, call: AggregateFunction, input: ByteReader): void {
	const state = call.deserialize(input);
	if (states.restore) states.restore(group, state);
	else states.merge(group, state);
}

function loadStates(
	input: ByteReader,
	functions: readonly AggregateFunction[],
	states: readonly GroupedStates[],
	groups: Uint32Array,
): void {
	for (const [i, call] of functions.entries()) for (const group of groups) restoreState(states[i]!, group, call, input);
}
