import { type AggregateFunction, createGroups, type GroupedStates, restoreState } from "../aggregates/aggregate-function.ts";
import { checkNoneRemoved } from "../aggregates/support.ts";
import { type Column, ColumnConst } from "../columns/index.ts";
import type { ByteReader, ByteWriter } from "../common/bytes.ts";
import type { SavingSteps } from "../processors/checkpoint.ts";
import { streamingTable } from "../processors/hash-table/choose.ts";
import { KeyColumns, type KeyTable, NO_GROUP } from "../processors/hash-table/key-table.ts";
import { type DataType, isFloat, removeNullable } from "../types/index.ts";
import { ColdGroups } from "./cold/cold-groups.ts";
import type { ColdRows, ColdRules } from "./cold/cold-store.ts";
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
	/** The states of the last result are kept as they are even if no rows are left. Otherwise they are new ones then. */
	readonly copiesEmpty?: boolean;
	/** At most so many rows and one more go into a chunk. */
	readonly maxBlockSize: number;
	/** The keys only keep groups apart, and are not among the columns of results. */
	readonly hidesKeys?: boolean;
	/** Groups that are not used for a while leave the memory, as those of the hybrid table of Proton do. */
	readonly cold?: ColdRules | undefined;
}

/** For groups that are only needed for a moment and all fit into memory. */
export const withoutCold = (layout: GroupLayout): GroupLayout => (layout.cold ? { ...layout, cold: undefined } : layout);

/** What the results have to know about a group in memory. */
const UNCHANGED = 0;
/** It was changed since the last result. */
const CHANGED = 1;
/** So it was, but then it was moved out of memory. */
const CHANGED_AND_COLD = 2;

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

/**
 * Whether results say that the window is a key as well: functions of users are told so, and sums of floating point numbers have other
 * last digits if all rows are added at once.
 */
const seesKeys = ({ isUserDefined, argumentTypes }: AggregateFunction): boolean =>
	isUserDefined === true || argumentTypes.some((type) => isFloat(removeNullable(type)));

/** Rows grouped by keys, all of them or those of a window or of a piece of one, with the states of the aggregate functions. */
export class Groups {
	readonly #layout: GroupLayout;
	#table: KeyTable | undefined;
	#keys = new KeyColumns();
	#states: readonly GroupedStates[];
	/** The values of `window_start` and `window_end`, one row each. */
	readonly #window: readonly Column[];
	/** Has the keys together with those of the window, which is what Proton orders the groups by. Filled when an order is wanted. */
	#ordered: KeyTable | undefined;
	/** Those that are not in memory. */
	readonly #cold: ColdGroups | undefined;
	/** For each group {@link UNCHANGED} or one of the others. */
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
	/** Number of groups in memory, with those that were moved out but still have their numbers. */
	#size = 0;
	/** The groups come in the order of their numbers. */
	#isSorted = false;

	constructor(layout: GroupLayout, window: readonly Column[] = []) {
		this.#layout = layout;
		this.#window = window;
		this.#table = layout.keyTypes.length > 0 ? streamingTable(layout.keyTypes) : undefined;
		this.#states = layout.functions.map(createGroups);
		this.#cold = layout.cold && this.#table && new ColdGroups(layout.cold);
	}

	/** Number of groups. Without keys there is one as soon as there are rows. */
	get size(): number {
		return this.#cold ? this.#cold.recency.size + this.#cold.store.size : this.#size;
	}

	/** Some groups are not in memory. Then only those of {@link views} can be asked for results or merged. */
	get hasCold(): boolean {
		return this.#cold !== undefined && this.#cold.store.size > 0;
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
		if (this.#cold) this.#warm(this.#cold, keys, scratch, rows);
		return scratch;
	}

	/** Notes that the groups of rows are used, and brings those back that are not in memory. */
	#warm(cold: ColdGroups, keys: readonly Column[], groups: Uint32Array, rows: number): void {
		const missing = cold.touch(groups, rows, this.#size);
		if (missing.length === 0) return;
		const { recency } = cold;
		if (cold.store.size > 0) {
			const wanted = keys.map((column) => column.gather(missing));
			const found = cold.store.find(wanted, missing.length, true);
			for (let i = 0; i < found.size; i++) {
				const group = groups[missing[found.wanted[i]!]!]!;
				this.#read(group, found.contents(i), cold.epoch);
				recency.touch(group);
			}
		}
		for (const row of missing) {
			const group = groups[row]!;
			if (recency.has(group)) continue;
			recency.touch(group);
			// It has been forgotten since it was changed.
			if (this.#isChanged[group] === CHANGED_AND_COLD) this.#startAnew(group);
		}
	}

	#startAnew(group: number): void {
		this.#isChanged[group] = CHANGED;
		if (!this.#previous) return;
		this.#previousCounts[group] = 0;
		for (const states of this.#previous) states.reset(group);
	}

	/** Moves the groups out of memory that were not used for the longest time, if there are too many. To be called after some were changed. */
	spill(): void {
		const cold = this.#cold;
		if (!cold || cold.excess <= 0) return;
		const groups = cold.recency.takeOldest(cold.excess);
		cold.putAway(
			groups,
			(kept) => this.#keysOf(kept),
			(group, output, epoch) => this.#write(group, output, epoch),
		);
		for (const group of groups) {
			for (const states of this.#states) states.reset(group);
			if (this.#layout.counts) this.#counts[group] = 0;
			if (this.#isChanged[group] === CHANGED) this.#isChanged[group] = CHANGED_AND_COLD;
		}
		if (this.#size - cold.recency.size > cold.mostGaps) this.#closeGaps(cold);
	}

	/** Gives the groups in memory new numbers, without gaps for those that were moved out. */
	#closeGaps(cold: ColdGroups): void {
		if (cold.recency.size === this.#size) return;
		const kept = this.#numbers();
		const groups = new Groups(withoutCold(this.#layout), this.#window);
		groups.adopt(this, kept);
		this.#table = groups.#table;
		this.#keys = groups.#keys;
		this.#states = groups.#states;
		this.#ordered = undefined;
		this.#isChanged = groups.#isChanged;
		this.#changed = groups.#changed;
		this.#changes = groups.#changes;
		this.#previous = groups.#previous;
		this.#counts = groups.#counts;
		this.#previousCounts = groups.#previousCounts;
		this.#size = groups.#size;
		cold.renumber(kept);
	}

	/** The numbers of all groups that are in memory. */
	#numbers(): Uint32Array {
		return this.#leaveOutCold(countUp(this.#size));
	}

	#leaveOutCold(groups: Uint32Array): Uint32Array {
		const { recency } = this.#cold ?? {};
		return recency && recency.size < this.#size ? groups.filter((group) => recency.has(group)) : groups;
	}

	/** Takes copies of groups of others that are not here yet, with all that is known about them. */
	adopt(others: Groups, picked: Uint32Array): void {
		if (picked.length === 0) return;
		const from = this.#size;
		this.#find({ keys: others.#keysOf(picked), args: [], rows: picked.length, delta: undefined });
		const numbers = new Int32Array(others.#size).fill(-1);
		for (let i = 0; i < picked.length; i++) numbers[picked[i]!] = from + i;
		for (const [i, states] of this.#states.entries()) {
			for (let k = 0; k < picked.length; k++) restoreState(states, from + k, others.#states[i]!.get(picked[k]!));
		}
		if (this.#layout.counts) for (let i = 0; i < picked.length; i++) this.#counts[from + i] = others.#counts[picked[i]!]!;
		this.#keepsPrevious = others.#keepsPrevious;
		for (const other of others.changedInTurn()) {
			const group = numbers[other]!;
			if (group < 0) continue;
			this.#mark(group);
			if (!others.#previous) continue;
			this.#makePrevious();
			this.#previousCounts[group] = others.#previousCounts[other]!;
			for (const [i, states] of this.#previous!.entries()) restoreState(states, group, others.#previous[i]!.get(other));
		}
	}

	#mark(group: number): void {
		if (this.#isChanged[group] === UNCHANGED) this.#changed[this.#changes++] = group;
		this.#isChanged[group] = CHANGED;
	}

	#makePrevious(): void {
		this.#previous ??= this.#layout.functions.map(createGroups);
		this.#previousCounts = grown(this.#previousCounts, this.#size);
		for (const states of this.#previous) states.ensure(this.#size);
	}

	/** Writes all that is known about a group. `epoch` is the number of the next result. Returns whether it has changed since the last one. */
	#write(group: number, output: ByteWriter, epoch: number): boolean {
		const { functions, counts } = this.#layout;
		const isChanged = this.#isChanged[group] === CHANGED;
		output.varUInt(isChanged ? epoch : 0);
		if (counts) output.i32(this.#counts[group]!);
		for (const [i, call] of functions.entries()) call.serialize(this.#states[i]!.get(group), output);
		if (!isChanged) return false;
		output.u8(this.#previous ? 1 : 0);
		if (!this.#previous) return true;
		output.i32(this.#previousCounts[group]!);
		for (const [i, call] of functions.entries()) call.serialize(this.#previous[i]!.get(group), output);
		return true;
	}

	/** Fills an empty group with what {@link #write} wrote. */
	#read(group: number, input: ByteReader, epoch: number): void {
		const { functions, counts } = this.#layout;
		const changedFor = input.varUInt();
		if (counts) this.#counts[group] = input.i32();
		for (const [i, call] of functions.entries()) restoreState(this.#states[i]!, group, call.deserialize(input));
		if (changedFor !== epoch) return;
		this.#mark(group);
		if (input.u8() === 0) return;
		this.#makePrevious();
		this.#previousCounts[group] = input.i32();
		for (const [i, call] of functions.entries()) {
			this.#previous![i]!.reset(group);
			restoreState(this.#previous![i]!, group, call.deserialize(input));
		}
	}

	/** An empty copy for some of these groups. */
	#makeView(): Groups {
		const view = new Groups(withoutCold(this.#layout), this.#window);
		view.#keepsPrevious = this.#keepsPrevious;
		return view;
	}

	#addCold(rows: ColdRows, order: Uint32Array, epoch: number): void {
		if (order.length === 0) return;
		const from = this.#size;
		const keys = rows.keys(this.#layout.keyTypes).map((column) => column.gather(order));
		this.#find({ keys, args: [], rows: order.length, delta: undefined });
		for (let i = 0; i < order.length; i++) this.#read(from + i, rows.contents(order[i]!), epoch);
	}

	/**
	 * All groups in parts that fit into memory: first these with what is in memory anyway, and then copies of the others. With
	 * `onlyChanged` groups that are not in memory are left out if they have not changed since the last result.
	 */
	*views(onlyChanged = false): Generator<Groups> {
		yield this;
		const cold = this.#cold;
		if (!cold) return;
		for (const rows of onlyChanged ? cold.changedRows() : cold.store.all()) yield this.#viewOf(rows, cold);
	}

	#viewOf(rows: ColdRows, cold: ColdGroups): Groups {
		const view = this.#makeView();
		const order = rows.inOrder();
		view.#addCold(rows, order, cold.epoch);
		view.#isSorted = true;
		return view;
	}

	/** Copies of the groups that others have in memory as well. */
	alsoIn(others: Groups): Groups {
		const view = this.#makeView();
		const wanted = others.#numbers();
		const numbers = this.#numbersOf(others, wanted);
		view.adopt(
			this,
			numbers.filter((group) => group !== NO_GROUP),
		);
		const cold = this.#cold;
		if (!cold || cold.store.size === 0) return view;
		const missing = wanted.filter((_, i) => numbers[i] === NO_GROUP);
		const found = cold.store.find(others.#keysOf(missing), missing.length, false);
		view.#addCold(found, countUp(found.size), cold.epoch);
		return view;
	}

	/** Lets go of the files. */
	close(): void {
		this.#cold?.store.close();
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
				if (isWindow && seesKeys(this.#layout.functions[i]!)) states.add(new Uint32Array(rows), args[i]!, 0, rows, delta);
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
				if (isChanged[group] === CHANGED) continue;
				isChanged[group] = CHANGED;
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
		this.#makePrevious();
		for (const group of groups) this.#previousCounts[group] = this.#counts[group]!;
		for (const [i, states] of this.#previous!.entries()) {
			for (const group of groups) {
				states.reset(group);
				// Without rows it is a new state, which has no value for `max` of nulls where the old one still has 0.
				if (this.#counts[group] !== 0 || this.#layout.copiesEmpty) states.merge(group, this.#states[i]!.get(group));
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
		return this.#numbersOf(others, countUp(others.#size));
	}

	#numbersOf(others: Groups, wanted: Uint32Array): Uint32Array {
		const numbers = new Uint32Array(wanted.length);
		if (this.#size === 0) return numbers.fill(NO_GROUP);
		if (!this.#table || wanted.length === 0) return numbers;
		this.#table.find(others.#keysOf(wanted), wanted.length, numbers);
		const { recency } = this.#cold ?? {};
		if (!recency || recency.size === this.#size) return numbers;
		return numbers.map((group) => (group !== NO_GROUP && recency.has(group) ? group : NO_GROUP));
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
		return this.#keepsPrevious && this.#isChanged[group] === CHANGED;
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
		return this.#isSorted ? countUp(this.#size) : this.#leaveOutCold(this.#inTable());
	}

	/** The same, without a look at what was moved out of memory. */
	#inTable(): Uint32Array {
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
		return this.#changes === 0 ? new Uint32Array(0) : this.order().filter((group) => this.#isChanged[group] === CHANGED);
	}

	/** Changed groups in the order of their first change. */
	changedInTurn(): Uint32Array {
		const changed = this.#changed.slice(0, this.#changes);
		return this.#cold ? changed.filter((group) => this.#isChanged[group] === CHANGED) : changed;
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
		return this.#changes > 0 || (this.#cold !== undefined && this.#cold.changed.length > 0);
	}

	/** Groups that still have rows. Those from which more rows were taken than they had count as well, as in Proton. */
	filled(groups: Uint32Array): Uint32Array {
		return groups.filter((group) => this.#counts[group]! !== 0);
	}

	/** Groups that had rows at the last result. */
	filledBefore(groups: Uint32Array): Uint32Array {
		return this.#previous ? groups.filter((group) => this.#previousCounts[group]! !== 0) : new Uint32Array(0);
	}

	/** Forgets the states of groups that have no rows left. `view` is this or one of {@link views}. */
	forgetEmpty(view: Groups, groups: Uint32Array): void {
		const empty = groups.filter((group) => view.#counts[group] === 0);
		if (empty.length === 0) return;
		if (view !== this) this.#cold!.store.find(view.#keysOf(empty), empty.length, true);
		else for (const states of this.#states) for (const group of empty) states.reset(group);
	}

	/** Whether the states of the last result are known. */
	get hasPrevious(): boolean {
		return this.#previous !== undefined;
	}

	/** After a result: nothing has changed any more. */
	settle(): void {
		for (let i = 0; i < this.#changes; i++) this.#isChanged[this.#changed[i]!] = UNCHANGED;
		this.#changes = 0;
		this.#cold?.settle();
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
		const step = Math.min(this.#layout.maxBlockSize, this.size) + 1;
		for (let start = 0; start < groups.length; start += step) yield groups.subarray(start, start + step);
	}

	/** Yields now and then, so that others have a turn. */
	*save(output: ByteWriter): SavingSteps {
		const cold = this.#cold;
		if (!cold) {
			yield* this.#save(output);
			return;
		}
		this.#closeGaps(cold);
		cold.prepareToSave((groups) => this.#keysOf(groups));
		output.varUInt(this.size);
		const kept = this.#numbers().filter((group) => !cold.isOver(group));
		if (kept.length > 0) {
			const isAll = kept.length === this.#size;
			const view = isAll ? this : this.#makeView();
			if (!isAll) view.adopt(this, kept);
			yield* view.#save(output);
			for (const group of kept) output.u32(cold.written[group]!);
		}
		for (const rows of cold.store.all()) {
			yield true;
			yield* this.#viewOf(rows, cold).#save(output);
			for (const row of rows.inOrder()) output.u32(rows.written[row]!);
		}
		output.varUInt(0);
		cold.store.expiry.save(output);
	}

	*#save(output: ByteWriter): SavingSteps {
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
		const cold = this.#cold;
		if (!cold || !saved.hasCold) {
			this.#load(input, saved);
			return;
		}
		const isSmall = input.varUInt() <= cold.mostHot;
		for (;;) {
			input.turnOver();
			const part = this.#makeView();
			part.#load(input, saved);
			const count = part.#size;
			if (count === 0) break;
			this.#keepsPrevious = part.#keepsPrevious;
			const written = Uint32Array.from({ length: count }, () => input.u32());
			if (isSmall) {
				this.adopt(part, countUp(count));
				cold.written.set(written, this.#size - count);
			} else {
				cold.put(
					countUp(count),
					part.#keysOf(countUp(count)),
					(group) => written[group]!,
					(group, output, epoch) => part.#write(group, output, epoch),
				);
			}
		}
		cold.store.expiry.load(input);
	}

	#load(input: ByteReader, saved: SavedLayout): void {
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
): SavingSteps {
	for (const [i, call] of functions.entries()) {
		const own = states[i]!;
		for (let at = 0; at < groups.length; at++) {
			call.serialize(own.get(groups[at]!), output);
			if (at % 1024 === 1023) yield;
		}
	}
}

function loadStates(
	input: ByteReader,
	functions: readonly AggregateFunction[],
	states: readonly GroupedStates[],
	groups: Uint32Array,
): void {
	for (const [i, call] of functions.entries()) for (const group of groups) restoreState(states[i]!, group, call.deserialize(input));
}
