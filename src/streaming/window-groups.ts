import { type Column, ColumnVector } from "../columns/index.ts";
import type { ByteReader, ByteWriter } from "../common/bytes.ts";
import type { SavingSteps } from "../processors/checkpoint.ts";
import { NumberMap } from "../processors/hash-table/maps.ts";
import type { DataType } from "../types/index.ts";
import { Buffers } from "./cold/expiry.ts";
import { type GroupLayout, type GroupRows, Groups } from "./groups.ts";
import type { SavedLayout } from "./saved-layout.ts";
import { loadColumn, saveColumn } from "./state-columns.ts";
import type { WindowOfBuckets } from "./window-times.ts";

/** Rows that go into different buckets, in the order of the buckets. */
interface Split {
	/** Nothing if the rows of each bucket follow each other already. */
	readonly rows: Uint32Array | undefined;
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
	const pieces = [0];
	const map = new NumberMap();
	map.add(data[0]! | 0, isLong ? data[1]! : 0, 0);
	for (; row < rows; row++) {
		const at = row * step;
		if (data[at] === data[at - step] && data[at + high] === data[at - step + high]) continue;
		if (map.add(data[at]! | 0, isLong ? data[at + 1]! : 0, map.size) !== pieces.length) return sortByTime(data, rows, isLong);
		pieces.push(row);
	}
	pieces.push(rows);
	return { rows: undefined, starts: Uint32Array.from(pieces) };
}

/** The same if rows with the same time lie apart. */
function sortByTime(data: ArrayLike<number>, rows: number, isLong: boolean): Split {
	const step = isLong ? 2 : 1;
	const high = isLong ? 1 : 0;
	const map = new NumberMap();
	const numbers = new Uint32Array(rows);
	let last = map.add(data[0]! | 0, isLong ? data[1]! : 0, 0);
	for (let row = 1; row < rows; row++) {
		const at = row * step;
		if (data[at] !== data[at - step] || data[at + high] !== data[at - step + high])
			last = map.add(data[at]! | 0, isLong ? data[at + 1]! : 0, map.size);
		numbers[row] = last;
	}
	const starts = new Uint32Array(map.size + 1);
	for (let row = 0; row < rows; row++) starts[numbers[row]! + 1]!++;
	for (let i = 0; i < map.size; i++) starts[i + 1]! += starts[i]!;
	const next = starts.slice();
	const order = new Uint32Array(rows);
	for (let row = 0; row < rows; row++) order[next[numbers[row]!]!++] = row;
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

export interface Bucket {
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
		const { cold } = layout;
		this.#layout = cold ? { ...layout, cold: { ...cold, buffers: new Buffers(cold.options) } } : layout;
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
		const sorted = split.rows ? pickRows(input, split.rows) : input;
		for (let i = 0; i + 1 < split.starts.length; i++) {
			const start = split.starts[i]!;
			const first = split.rows ? split.rows[start]! : start;
			this.addToBucket(
				BigInt(times!.get(first) as number | bigint),
				() => window.map((column) => column.gather(Uint32Array.of(first))),
				sliceRows(sorted, start, split.starts[i + 1]!),
			);
		}
	}

	/** Adds rows of the same bucket. `window` gives the values of its keys, one row each. */
	addToBucket(name: bigint, window: () => readonly Column[], input: GroupRows): void {
		const { groups } = this.#bucket(name, window);
		groups.add(input);
		groups.spill();
	}

	/** Like {@link addToBucket}, but gives the results after each row as well. */
	addEachToBucket(name: bigint, window: () => readonly Column[], input: GroupRows): Column[] {
		const { groups } = this.#bucket(name, window);
		const results = groups.addEach(input);
		groups.spill();
		return results;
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

	/** The groups of a bucket, and the values of its keys `window_start` and `window_end`. */
	bucket(name: bigint): Bucket | undefined {
		return this.#buckets.get(name);
	}

	/** After a result: nothing has changed in these windows any more. */
	settle(windows: readonly WindowOfBuckets[]): void {
		for (const { buckets } of windows) for (const name of buckets) this.#buckets.get(name)?.groups.settle();
	}

	/** Forgets the buckets up to one, including it. */
	removeUpTo(last: bigint): void {
		let count = 0;
		while (count < this.#sorted.length && this.#sorted[count]! <= last) {
			const name = this.#sorted[count++]!;
			this.#buckets.get(name)!.groups.close();
			this.#buckets.delete(name);
		}
		if (count > 0) this.#sorted = this.#sorted.slice(count);
	}

	*save(output: ByteWriter): SavingSteps {
		output.varUInt(this.#sorted.length);
		for (const name of this.#sorted) {
			const { groups, window } = this.#buckets.get(name)!;
			yield true;
			output.u64(name);
			for (const [i, type] of this.#layout.windowTypes.entries()) saveColumn(output, type, window[i]!);
			yield* groups.save(output);
		}
	}

	load(input: ByteReader, saved: SavedLayout): void {
		for (let left = input.varUInt(); left > 0; left--) {
			input.turnOver();
			const name = input.i64();
			const window = this.#layout.windowTypes.map((type) => loadColumn(input, type, 1));
			this.#bucket(name, () => window).groups.load(input, saved);
		}
	}
}
