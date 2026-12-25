import { AggregateFunctionType } from "../../aggregates/index.ts";
import { type Column, ColumnAggregateState, concatColumns } from "../../columns/index.ts";
import { Block, type Header } from "../../common/block.ts";
import { DbError } from "../../common/errors.ts";
import { MergeQueue } from "../../processors/sort/merge-queue.ts";
import { commonStructure, hasDynamicStructure, withStructure } from "../../types/index.ts";
import type { MergingRules } from "./merging-rules.ts";

/** Gives rows that are in order, block by block, and nothing at the end. */
export interface SortedInput {
	next(): Block | undefined | Promise<Block | undefined>;
}

export interface MergeOptions {
	readonly header: Header;
	/** Names of the columns that the rows are ordered by. */
	readonly keys: readonly string[];
	readonly directions?: readonly (1 | -1)[] | undefined;
	readonly rules: MergingRules | { readonly mode: "aggregating" };
	readonly maxRows: number;
	/** 0 for no limit. */
	readonly maxBytes: number;
	/** Makes blocks about as big as those that the rows come from. */
	readonly averageSize?: boolean | undefined;
	/** Leaves out rows that take others back but have none to take back, for `FINAL`. */
	readonly onlyPositive?: boolean | undefined;
	/** Which of the keys is the version, so that rows of different versions have the same key; -1 for none. */
	readonly versionKey?: number;
}

/** The place of one input in the merge. */
interface Cursor {
	readonly input: number;
	block: Block;
	keys: readonly Column[];
	row: number;
	last: number;
}

/** A row that was seen before and may still be needed. */
interface RowRef {
	readonly block: Block;
	readonly keys: readonly Column[];
	readonly row: number;
}

/** What a merge gives: a block, or the number of the input that it needs more rows of. Neither at the end. */
interface Step {
	readonly block?: Block | undefined;
	readonly input?: number | undefined;
	readonly done?: boolean;
}

/** Rows picked from blocks, for the next block of the result. */
class PickedRows {
	readonly #header: Header;
	readonly #maxRows: number;
	readonly #maxBytes: number;
	readonly #averageSize: boolean;
	#blocks: Block[] = [];
	#places = new Map<Block, number>();
	/** The number of the block of each row, and the row in it. */
	#from: Uint32Array;
	#rows: Uint32Array;
	#last: Block | undefined;
	#lastPlace = 0;
	#lastBytes = 0;
	#bytes = 0;
	#sizes = 0;
	size = 0;

	constructor({ header, maxRows, maxBytes, averageSize = false }: MergeOptions) {
		this.#header = header;
		this.#maxRows = maxRows;
		this.#maxBytes = maxBytes;
		this.#averageSize = averageSize;
		const capacity = Math.min(maxRows, 65536) + 2;
		this.#from = new Uint32Array(capacity);
		this.#rows = new Uint32Array(capacity);
	}

	add(block: Block, row: number): void {
		if (block !== this.#last) {
			let place = this.#places.get(block);
			if (place === undefined) {
				place = this.#blocks.push(block) - 1;
				this.#places.set(block, place);
			}
			this.#last = block;
			this.#lastPlace = place;
			this.#lastBytes = this.#maxBytes > 0 ? block.columns.reduce((total, { column }) => total + column.byteSize(), 0) / block.rows : 0;
		}
		if (this.size === this.#rows.length) {
			this.#from = grown(this.#from);
			this.#rows = grown(this.#rows);
		}
		this.#from[this.size] = this.#lastPlace;
		this.#rows[this.size++] = row;
		this.#bytes += this.#lastBytes;
		this.#sizes += block.rows;
	}

	get full(): boolean {
		if (this.size >= this.#maxRows) return true;
		if (this.#maxBytes > 0 && this.#bytes >= this.#maxBytes) return true;
		return this.#averageSize && this.size > 0 && this.size >= Math.floor(this.#sizes / this.size);
	}

	/** Gives the rows and starts anew. `groups` has the rows that belong to each one that was picked. */
	take(groups?: StateGroups): Block {
		const count = this.size;
		const blocks = this.#blocks;
		const rows = new Int32Array(count);
		// Only a small range of the rows of each block is needed when there are many of them.
		const firsts = new Uint32Array(blocks.length).fill(0xffffffff);
		const ends = new Uint32Array(blocks.length);
		for (let i = 0; i < count; i++) {
			const place = this.#from[i]!;
			const row = this.#rows[i]!;
			if (row < firsts[place]!) firsts[place] = row;
			if (row >= ends[place]!) ends[place] = row + 1;
		}
		/** What to add to the number of a row in its block for its place among the ranges of all blocks. */
		const shifts = new Int32Array(blocks.length);
		for (let i = 0, start = 0; i < blocks.length; i++) {
			shifts[i] = start - firsts[i]!;
			start += ends[i]! - firsts[i]!;
		}
		for (let i = 0; i < count; i++) rows[i] = shifts[this.#from[i]!]! + this.#rows[i]!;
		const isRun = count > 0 && blocks.length === 1 && rows[count - 1]! - rows[0]! === count - 1;
		const columns = this.#header.map(({ name, type }, i) => {
			if (count === 0) return { name, type, column: type.createColumn() };
			if (groups && type instanceof AggregateFunctionType) return { name, type, column: groups.merge(i, type) };
			const whole = concatColumns(blocks.map((block, place) => block.columns[i]!.column.full().slice(firsts[place]!, ends[place]!)));
			return { name, type, column: isRun ? whole.slice(rows[0]!, rows[0]! + count) : whole.gather(rows) };
		});
		this.#blocks = [];
		this.#places = new Map();
		this.#last = undefined;
		this.size = 0;
		this.#bytes = 0;
		this.#sizes = 0;
		return new Block(columns, count);
	}
}

function grown(array: Uint32Array): Uint32Array {
	const result = new Uint32Array(array.length * 2);
	result.set(array);
	return result;
}

/** Rows with the same key whose states of aggregate functions become one. */
class StateGroups {
	readonly #groups: RowRef[][] = [];

	start(row: RowRef): void {
		this.#groups.push([row]);
	}

	add(row: RowRef): void {
		this.#groups.at(-1)!.push(row);
	}

	merge(column: number, { function: call }: AggregateFunctionType): Column {
		const columnOf = ({ block }: RowRef) => block.columns[column]!.column.full() as ColumnAggregateState;
		const stateOf = (row: RowRef) => columnOf(row).states[row.row]!;
		const { create } = columnOf(this.#groups[0]![0]!);
		const states = this.#groups.map((group) => {
			if (group.length === 1) return stateOf(group[0]!);
			const merged = create();
			for (const row of group) call.merge(merged.state, stateOf(row).state);
			return merged;
		});
		return new ColumnAggregateState(states, create);
	}
}

/** Merges inputs that are in order. What becomes of rows with the same key is up to subclasses. */
abstract class RowMerger {
	protected readonly options: MergeOptions;
	protected readonly picked: PickedRows;
	protected queue: MergeQueue<Cursor> = new MergeQueue<Cursor>([], () => false);
	readonly #keys: readonly number[];
	readonly #cursors: (Cursor | undefined)[] = [];
	readonly #greater: (a: Cursor, b: Cursor) => boolean;
	readonly #directions: readonly (1 | -1)[];

	constructor(options: MergeOptions) {
		this.options = options;
		this.picked = new PickedRows(options);
		this.#keys = options.keys.map((name) => this.position(name));
		const directions = options.directions ?? options.keys.map(() => 1 as const);
		this.#directions = directions;
		this.#greater = (a, b) => {
			for (let i = 0; i < directions.length; i++) {
				const order = a.keys[i]!.compare(a.row, b.keys[i]!, b.row, 1);
				if (order !== 0) return order * directions[i]! > 0;
			}
			return a.input > b.input;
		};
	}

	protected position(name: string): number {
		return this.options.header.findIndex((column) => column.name === name);
	}

	/** Sets the first block of each input. */
	start(blocks: readonly (Block | undefined)[]): void {
		for (const [input, block] of blocks.entries()) if (block) this.#place(input, block);
		this.queue = new MergeQueue<Cursor>(
			this.#cursors.filter((cursor) => cursor !== undefined),
			this.#greater,
		);
	}

	#place(input: number, block: Block): Cursor {
		const keys = this.#keys.map((key) => block.columns[key]!.column.full());
		let cursor = this.#cursors[input];
		if (cursor) Object.assign(cursor, { block, keys, row: 0, last: block.rows - 1 });
		else this.#cursors[input] = cursor = { input, block, keys, row: 0, last: block.rows - 1 };
		return cursor;
	}

	/** Takes the next block of an input. */
	put(input: number, block: Block): void {
		this.queue.push(this.#place(input, block));
	}

	/** Goes on to the next row. Returns the number of the input if it has no more rows. */
	protected advance(cursor: Cursor): number | undefined {
		if (cursor.row < cursor.last) {
			cursor.row++;
			this.queue.update();
			return undefined;
		}
		this.queue.remove();
		return cursor.input;
	}

	/** True if all rows of the block of `a` come before those of `b`. */
	protected isBefore(a: Cursor, b: Cursor): boolean {
		for (let i = 0; i < this.#directions.length; i++) {
			const order = a.keys[i]!.compare(a.last, b.keys[i]!, 0, 1);
			if (order !== 0) return order * this.#directions[i]! < 0;
		}
		return a.input <= b.input;
	}

	/** True if the rows have the same key. The key column at `skipped` is not looked at. */
	protected hasSameKey(a: RowRef, b: RowRef, skipped = -1): boolean {
		for (let i = 0; i < a.keys.length; i++) {
			if (i !== skipped && a.keys[i]!.compare(a.row, b.keys[i]!, b.row, 1) !== 0) return false;
		}
		return true;
	}

	protected pick({ block, row }: RowRef): void {
		this.picked.add(block, row);
	}

	abstract step(): Step;
}

const refOf = ({ block, keys, row }: Cursor): RowRef => ({ block, keys, row });

/** Keeps all rows. */
class PlainMerger extends RowMerger {
	#whole: { readonly block: Block; readonly input: number } | undefined;

	step(): Step {
		const { queue, picked } = this;
		if (this.#whole) {
			const { block, input } = this.#whole;
			this.#whole = undefined;
			return { block, input };
		}
		while (queue.size > 0) {
			if (picked.full) return { block: picked.take() };
			const { top } = queue;
			if (top.row === 0 && (queue.size === 1 || this.isBefore(top, queue.second))) {
				queue.remove();
				const { block, input } = top;
				if (picked.size === 0) return { block, input };
				this.#whole = { block, input };
				return { block: picked.take() };
			}
			picked.add(top.block, top.row);
			const input = this.advance(top);
			if (input !== undefined) return { input };
		}
		return { block: picked.take(), done: true };
	}
}

/** Keeps the last row of each key, or the one with the greatest version. */
class ReplacingMerger extends RowMerger {
	readonly #version: number;
	readonly #versionKey: number;
	#selected: RowRef | undefined;

	constructor(options: MergeOptions, version: string | undefined) {
		super(options);
		this.#version = version ? this.position(version) : -1;
		this.#versionKey = options.versionKey ?? -1;
	}

	step(): Step {
		const { queue, picked } = this;
		while (queue.size > 0) {
			const { top } = queue;
			const current = refOf(top);
			if (!this.#selected || !this.hasSameKey(current, this.#selected, this.#versionKey)) {
				if (picked.full) return { block: picked.take() };
				if (this.#selected) this.pick(this.#selected);
				this.#selected = undefined;
			}
			if (!this.#selected || this.#isNewer(current, this.#selected)) this.#selected = current;
			const input = this.advance(top);
			if (input !== undefined) return { input };
		}
		if (picked.full) return { block: picked.take() };
		if (this.#selected) this.pick(this.#selected);
		return { block: picked.take(), done: true };
	}

	#isNewer(row: RowRef, other: RowRef): boolean {
		if (this.#version < 0) return true;
		return (
			row.block.columns[this.#version]!.column.full().compare(row.row, other.block.columns[this.#version]!.column.full(), other.row, 1) >= 0
		);
	}
}

function signs(block: Block, column: number): Int8Array {
	return (block.columns[column]!.column.full() as unknown as { data: Int8Array }).data;
}

/** A row that neither adds something nor takes it back. */
export class WrongSign extends DbError {
	constructor(sign: number) {
		super("INCORRECT_DATA", `Incorrect data: Sign = ${sign} (must be 1 or -1).`);
	}
}

/** Keeps the first row that takes one back and the last one that comes, unless they are about each other. */
class CollapsingMerger extends RowMerger {
	readonly #sign: number;
	#key: RowRef | undefined;
	#firstNegative: RowRef | undefined;
	#lastPositive: RowRef | undefined;
	#positive = 0;
	#negative = 0;
	#endsPositive = false;

	constructor(options: MergeOptions, sign: string) {
		super(options);
		this.#sign = this.position(sign);
	}

	/** Picks what is left of the rows of a key. A block that was full before is returned. */
	#pickRows(): Block | undefined {
		const positive = this.#positive;
		const negative = this.#negative;
		let full: Block | undefined;
		if ((positive > 0 || negative > 0) && (this.#endsPositive || positive !== negative)) {
			if (positive <= negative && !this.options.onlyPositive) this.pick(this.#firstNegative!);
			if (positive >= negative) {
				if (this.picked.full) full = this.picked.take();
				this.pick(this.#lastPositive!);
			}
		}
		this.#firstNegative = undefined;
		this.#lastPositive = undefined;
		this.#positive = 0;
		this.#negative = 0;
		return full;
	}

	step(): Step {
		const { queue, picked } = this;
		if (picked.full) return { block: picked.take() };
		while (queue.size > 0) {
			const { top } = queue;
			const current = refOf(top);
			this.#key ??= current;
			if (!this.hasSameKey(this.#key, current)) {
				if (picked.full) return { block: picked.take() };
				const block = this.#pickRows();
				this.#key = current;
				if (block) return { block };
			}
			const sign = signs(top.block, this.#sign)[top.row]!;
			if (sign !== 1 && sign !== -1) throw new WrongSign(sign);
			if (sign === 1) {
				this.#positive++;
				this.#endsPositive = true;
				this.#lastPositive = current;
			} else {
				if (this.#negative++ === 0) this.#firstNegative = current;
				this.#endsPositive = false;
			}
			const input = this.advance(top);
			if (input !== undefined) return { input };
		}
		const block = this.#pickRows();
		if (block) return { block };
		return { block: picked.take(), done: true };
	}
}

/** Rows that are waiting for one that takes them back. */
const MOST_WAITING = 8192;

/** Removes pairs of rows next to each other of which one takes the other back. */
class VersionedCollapsingMerger extends RowMerger {
	readonly #sign: number;
	readonly #versionKey: number;
	readonly #most: number;
	#waiting: RowRef[] = [];
	#start = 0;
	#waitingSign = 0;

	constructor(options: MergeOptions, sign: string) {
		super(options);
		this.#sign = this.position(sign);
		this.#versionKey = options.versionKey ?? -1;
		this.#most = Math.min(Math.max(3, options.maxRows), MOST_WAITING) - 1;
	}

	get #count(): number {
		return this.#waiting.length - this.#start;
	}

	/** Picks the row that has waited longest. */
	#release(): void {
		this.pick(this.#waiting[this.#start++]!);
		if (this.#start > 1024 || this.#start === this.#waiting.length) {
			this.#waiting = this.#waiting.slice(this.#start);
			this.#start = 0;
		}
	}

	step(): Step {
		const { queue, picked } = this;
		while (queue.size > 0) {
			const { top } = queue;
			const current = refOf(top);
			let release = 0;
			if (this.#count > 0) {
				if (!this.hasSameKey(current, this.#waiting.at(-1)!, this.#versionKey)) release = this.#count;
				else if (this.#count >= this.#most) release = 1;
			}
			for (; release > 0; release--) {
				this.#release();
				if (picked.full) return { block: picked.take() };
			}
			const sign = signs(top.block, this.#sign)[top.row]!;
			if (this.#count === 0) this.#waitingSign = sign;
			if (sign === this.#waitingSign) this.#waiting.push(current);
			else this.#waiting.pop();
			const input = this.advance(top);
			if (input !== undefined) return { input };
		}
		while (this.#count > 0) {
			this.#release();
			if (picked.full) return { block: picked.take() };
		}
		return { block: picked.take(), done: true };
	}
}

/** Merges the states of aggregate functions of rows with the same key. */
class AggregatingMerger extends RowMerger {
	#key: RowRef | undefined;
	#groups = new StateGroups();

	#take(): Block {
		const block = this.picked.take(this.#groups);
		this.#groups = new StateGroups();
		return block;
	}

	step(): Step {
		const { queue, picked } = this;
		while (queue.size > 0) {
			const { top } = queue;
			const current = refOf(top);
			if (this.#key && this.hasSameKey(this.#key, current)) this.#groups.add(current);
			else {
				if (picked.full) {
					this.#key = undefined;
					return { block: this.#take() };
				}
				this.#key = current;
				this.pick(current);
				this.#groups.start(current);
			}
			const input = this.advance(top);
			if (input !== undefined) return { input };
		}
		return { block: this.#take(), done: true };
	}
}

function makeMerger(options: MergeOptions): RowMerger {
	const { rules } = options;
	switch (rules.mode) {
		case "ordinary":
			return new PlainMerger(options);
		case "replacing":
			return new ReplacingMerger(options, rules.version);
		case "collapsing":
			return new CollapsingMerger(options, rules.sign!);
		case "versioned_collapsing":
			return new VersionedCollapsingMerger(options, rules.sign!);
		case "aggregating":
			return new AggregatingMerger(options);
	}
}

/** Merges inputs whose rows are in the order of the key. Rows with the same key come in the order of the inputs. */
export async function* mergeSorted(inputs: readonly SortedInput[], options: MergeOptions): AsyncGenerator<Block, void> {
	const read = async (input: number): Promise<Block | undefined> => {
		for (;;) {
			const next = inputs[input]!.next();
			const block = next instanceof Promise ? await next : next;
			if (!block || block.rows > 0) return block;
		}
	};
	const merger = makeMerger(options);
	const first: (Block | undefined)[] = [];
	for (let input = 0; input < inputs.length; input++) first.push(await read(input));
	merger.start(first);
	const structures = options.header.map(({ type }, i) => {
		if (!hasDynamicStructure(type)) return undefined;
		return commonStructure(
			type,
			first.flatMap((block) => (block ? [block.columns[i]!.column.full()] : [])),
		);
	});
	const isDynamic = structures.some((structure) => structure);
	/** All blocks have the paths and types in their columns that the first blocks of the inputs have together. */
	const adjusted = ({ columns, rows }: Block): Block => {
		const changed = columns.map((entry, i) => {
			const structure = structures[i];
			return structure ? { ...entry, column: withStructure(entry.column.full(), structure) } : entry;
		});
		return new Block(changed, rows);
	};
	for (;;) {
		const { block, input, done } = merger.step();
		if (block && block.rows > 0) yield isDynamic ? adjusted(block) : block;
		if (done) return;
		if (input === undefined) continue;
		const next = await read(input);
		if (next) merger.put(input, next);
	}
}

/** Applies the rules of a table to rows that are in order. */
export function mergeBlock(block: Block, keys: readonly string[], rules: MergingRules, versionKey: number): Block {
	if (rules.mode === "ordinary" || block.rows === 0) return block;
	const merger = makeMerger({ header: block.header, keys, rules, versionKey, maxRows: block.rows + 1, maxBytes: 0 });
	merger.start([block]);
	for (;;) {
		const { block: result, done } = merger.step();
		if (done) return result!;
	}
}
