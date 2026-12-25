import { type Column, ColumnConst, ColumnVector } from "../columns/index.ts";
import type { ByteReader, ByteWriter } from "../common/bytes.ts";
import { NumberMap } from "../processors/hash-table/maps.ts";
import type { DataType } from "../types/index.ts";
import { type GroupLayout, type GroupRows, Groups } from "./groups.ts";
import { loadColumn, saveColumn } from "./state-columns.ts";
import type { WindowOfBuckets } from "./window-times.ts";

/** Rows that go into different buckets, in the order of the buckets. */
interface Split {
	readonly rows: Uint32Array;
	/** Where the rows of each bucket begin, and the number of all. */
	readonly starts: Uint32Array;
}

/** Sorts rows by a column of times, or returns nothing if all have the same time. */
function splitByTime(column: ColumnVector, rows: number): Split | undefined {
	const isLong = column.data.BYTES_PER_ELEMENT === 8;
	const data = (isLong ? column.words : column.data) as ArrayLike<number>;
	const step = isLong ? 2 : 1;
	const high = isLong ? 1 : 0;
	let row = 1;
	while (row < rows && data[row * step] === data[0] && data[row * step + high] === data[high]) row++;
	if (row >= rows) return undefined;
	const map = new NumberMap();
	const numbers = new Uint32Array(rows);
	let last = map.add(data[0]! | 0, isLong ? data[1]! : 0, 0);
	for (; row < rows; row++) {
		const at = row * step;
		if (data[at] !== data[at - step] || data[at + high] !== data[at - step + high])
			last = map.add(data[at]! | 0, isLong ? data[at + 1]! : 0, map.size);
		numbers[row] = last;
	}
	const starts = new Uint32Array(map.size + 1);
	for (row = 0; row < rows; row++) starts[numbers[row]! + 1]!++;
	for (let i = 0; i < map.size; i++) starts[i + 1]! += starts[i]!;
	const next = starts.slice();
	const order = new Uint32Array(rows);
	for (row = 0; row < rows; row++) order[next[numbers[row]!]!++] = row;
	return { rows: order, starts };
}

/** The same columns are often arguments of several functions. */
function gatherer(rows: Uint32Array): (column: Column) => Column {
	const known = new Map<Column, Column>();
	return (column) => {
		let result = known.get(column);
		if (!result) known.set(column, (result = column.gather(rows)));
		return result;
	};
}

export function pickRows({ keys, args, delta }: GroupRows, rows: Uint32Array): GroupRows {
	const gather = gatherer(rows);
	return {
		keys: keys.map(gather),
		args: args.map((list) => list.map(gather)),
		rows: rows.length,
		delta: delta && Int8Array.from(rows, (row) => delta[row]!),
	};
}

function sliceRows({ keys, args, delta }: GroupRows, start: number, end: number): GroupRows {
	const cut = (column: Column): Column => column.slice(start, end);
	return { keys: keys.map(cut), args: args.map((list) => list.map(cut)), rows: end - start, delta: delta?.subarray(start, end) };
}

/** A column with one time. */
export function timeColumn(type: DataType, time: bigint): ColumnVector {
	const { kind } = type.createColumn() as ColumnVector;
	return ColumnVector.of(kind, [kind === "i64" || kind === "u64" ? time : Number(time)]);
}

interface Bucket {
	readonly groups: Groups;
	/** Values of the keys `window_start` and `window_end`. */
	readonly window: readonly Column[];
}

/** Groups of rows by time: each bucket has those of a window, or of a piece that several windows share. */
export class WindowGroups {
	readonly #layout: GroupLayout;
	readonly #buckets = new Map<bigint, Bucket>();
	#sorted: bigint[] = [];

	constructor(layout: GroupLayout) {
		this.#layout = layout;
	}

	/** The names of all buckets in order. */
	get buckets(): readonly bigint[] {
		return this.#sorted;
	}

	/** Number of groups in all buckets. */
	get size(): number {
		let size = 0;
		for (const { groups } of this.#buckets.values()) size += groups.size;
		return size;
	}

	/** `window` are the columns `window_start` and `window_end`, as far as they are keys. The first one names the bucket. */
	add(window: readonly Column[], input: GroupRows): void {
		const [times] = window;
		const split = splitByTime(times as ColumnVector, input.rows);
		if (!split) {
			this.addToBucket(BigInt(times!.get(0) as number | bigint), () => window.map((column) => column.gather(Uint32Array.of(0))), input);
			return;
		}
		const sorted = pickRows(input, split.rows);
		for (let i = 0; i + 1 < split.starts.length; i++) {
			const start = split.starts[i]!;
			const first = split.rows[start]!;
			this.addToBucket(
				BigInt(times!.get(first) as number | bigint),
				() => window.map((column) => column.gather(Uint32Array.of(first))),
				sliceRows(sorted, start, split.starts[i + 1]!),
			);
		}
	}

	/** Adds rows of the same bucket. `window` gives the values of its keys, one row each. */
	addToBucket(name: bigint, window: () => readonly Column[], input: GroupRows): void {
		this.#bucket(name, window).groups.add(input);
	}

	/** Like {@link addToBucket}, but gives the results after each row as well. */
	addEachToBucket(name: bigint, window: () => readonly Column[], input: GroupRows): Column[] {
		return this.#bucket(name, window).groups.addEach(input);
	}

	#bucket(name: bigint, window: () => readonly Column[]): Bucket {
		let bucket = this.#buckets.get(name);
		if (!bucket) {
			const values = window();
			bucket = { groups: new Groups(this.#layout, values), window: values };
			this.#buckets.set(name, bucket);
			const isLast = this.#sorted.length === 0 || this.#sorted.at(-1)! < name;
			this.#sorted.push(name);
			if (!isLast) this.#sorted.sort((a, b) => (a < b ? -1 : 1));
		}
		return bucket;
	}

	/** Keys and results of the groups of a window, or only of those that have changed. Nothing if there are none. */
	columns({ buckets }: WindowOfBuckets, onlyChanged: boolean): { columns: Column[]; rows: number } | undefined {
		const parts = buckets.map((name) => this.#buckets.get(name)!).filter((bucket) => bucket !== undefined);
		if (parts.length === 0 || (onlyChanged && !parts.some(({ groups }) => groups.hasChanges))) return undefined;
		let { groups } = parts[0]!;
		let picked: Uint32Array;
		if (parts.length === 1) picked = onlyChanged ? groups.changedInOrder() : groups.order();
		else {
			// A piece alone says nothing about the window, so that its times do not count.
			const { windowTypes } = this.#layout;
			groups = new Groups(
				{ ...this.#layout, tracking: "none" },
				windowTypes.map((type) => timeColumn(type, 0n)),
			);
			const lists = parts.map((part) => part.groups);
			for (const list of lists) groups.merge(list, list.order());
			picked = onlyChanged ? groups.pickChangedIn(lists) : groups.order();
		}
		if (picked.length === 0) return undefined;
		const window = parts[0]!.window.map((value) => new ColumnConst(value, picked.length));
		return { columns: [...window, ...groups.columns(picked)], rows: picked.length };
	}

	/** After a result: nothing has changed in these windows any more. */
	settle(windows: readonly WindowOfBuckets[]): void {
		for (const { buckets } of windows) for (const name of buckets) this.#buckets.get(name)?.groups.settle();
	}

	/** Forgets the buckets up to one, including it. */
	removeUpTo(last: bigint): void {
		let count = 0;
		while (count < this.#sorted.length && this.#sorted[count]! <= last) this.#buckets.delete(this.#sorted[count++]!);
		if (count > 0) this.#sorted = this.#sorted.slice(count);
	}

	save(output: ByteWriter): void {
		output.varUInt(this.#sorted.length);
		for (const name of this.#sorted) {
			const { groups, window } = this.#buckets.get(name)!;
			output.u64(name);
			for (const [i, type] of this.#layout.windowTypes.entries()) saveColumn(output, type, window[i]!);
			groups.save(output);
		}
	}

	load(input: ByteReader): void {
		for (let left = input.varUInt(); left > 0; left--) {
			const name = input.i64();
			const window = this.#layout.windowTypes.map((type) => loadColumn(input, type, 1));
			this.#bucket(name, () => window).groups.load(input);
		}
	}
}
