import type { Column } from "../../columns/index.ts";
import { formatReadableSize } from "../../common/readable.ts";
import { ColumnCodec } from "../../serialization/column-codec.ts";
import type { TemporaryData, TemporaryFile } from "../../storage/temporary-data.ts";
import type { DataType } from "../../types/index.ts";
import { compareAcross, type SortKey } from "../sort/compare.ts";
import { concatRows, mergeRuns, type SortKeys } from "../sort/merge-runs.ts";
import { MergedBlocks } from "../sort/merged-blocks.ts";

export interface SortedRows {
	readonly columns: readonly Column[];
	readonly rows: number;
}

/** Finds what rows are sorted by. */
export type RowOrder = Pick<SortKeys, "of" | "unordered">;

/** Sorted rows that are read block by block. */
export interface SortedRun {
	/** Rows of each block. */
	readonly blocks: readonly number[];
	/** Rows that were not read yet. */
	readonly rows: number;
	/** The next block. */
	read(): SortedRows | undefined;
}

/** A run of which one block at a time is in memory. */
interface Run {
	readonly source: SortedRun;
	keys: readonly SortKey[];
	block: SortedRows;
	/** The first row of the block that was not taken yet. */
	at: number;
}

const nothing: SortedRows = { columns: [], rows: 0 };

const slice = ({ columns, rows }: SortedRows, start: number, end: number): SortedRows =>
	start === 0 && end === rows ? { columns, rows } : { columns: columns.map((column) => column.slice(start, end)), rows: end - start };

const columnsOf = (keys: readonly SortKey[]): Column[] => keys.map(({ column }) => column);

/** Sorted runs of rows in files, and how they are merged. Rows with equal keys come in the order of their runs. */
export class SortedRuns {
	readonly #data: TemporaryData;
	readonly #codec: ColumnCodec;
	readonly #keys: SortKeys;
	readonly #blockSize: number;
	readonly #limit: number;
	readonly #files: TemporaryFile[] = [];

	/** `types` are those of the columns, and `limit` is the number of rows that are needed; 0 means all. */
	constructor(data: TemporaryData, types: readonly DataType[], keys: SortKeys, blockSize: number, limit: number) {
		this.#data = data;
		this.#codec = new ColumnCodec(types);
		this.#keys = keys;
		this.#blockSize = blockSize;
		this.#limit = limit;
	}

	get count(): number {
		return this.#files.length;
	}

	/** Writes the next run, which takes about so many bytes. */
	async write(blocks: AsyncIterable<SortedRows>, bytes: number): Promise<void> {
		const data = this.#data;
		const file = data.create(bytes);
		const source = "MergeSortingTransform";
		data.log("information", source, `Sorting and writing part of data into temporary file ${file.path}`);
		for await (const { columns, rows } of blocks) file.write(rows, (output) => this.#codec.write(output, columns, 0, rows));
		data.countWritten(file);
		this.#files.push(file);
		data.log(
			"information",
			source,
			`Done writing part of data into temporary file ${file.path}, compressed ${formatReadableSize(file.packed)}, uncompressed ${formatReadableSize(file.size)} `,
		);
	}

	/** Reads all runs again and gives their rows in order. `rest` is one more run, which comes last. `breathe` is called now and then. */
	merge(rest: readonly SortedRows[], breathe: () => Promise<void>): AsyncGenerator<SortedRows, void> {
		this.#data.countMerge();
		this.#data.log("information", "MergeSortingTransform", `There are ${this.count} temporary sorted parts to merge`);
		const runs = this.#files.map((file): SortedRun => {
			const read = (): SortedRows | undefined => {
				const block = file.read();
				return block && { columns: this.#codec.read(block.input, block.rows), rows: block.rows };
			};
			return {
				blocks: file.blocks,
				get rows() {
					return file.rows;
				},
				read,
			};
		});
		return mergeSortedRuns([...runs, runInMemory(rest)], this.#keys, this.#blockSize, breathe, this.#limit);
	}
}

/** A run whose blocks are all there. They are forgotten one by one. */
export function runInMemory(blocks: readonly SortedRows[]): SortedRun {
	const waiting = [...blocks].reverse();
	const sizes = blocks.map(({ rows }) => rows);
	let left = sizes.reduce((sum, rows) => sum + rows, 0);
	return {
		blocks: sizes,
		get rows() {
			return left;
		},
		read() {
			const block = waiting.pop();
			left -= block?.rows ?? 0;
			return block;
		},
	};
}

/**
 * Gives the rows of all runs in order, in the blocks that Proton makes of them. Rows with equal keys come in the order of their runs.
 * `limit` is the number of rows that are needed; 0 means all. `breathe` is called now and then.
 */
export async function* mergeSortedRuns(
	sources: readonly SortedRun[],
	keys: RowOrder,
	blockSize: number,
	breathe: () => Promise<void>,
	limit = 0,
): AsyncGenerator<SortedRows, void> {
	const runs = sources.map((source): Run => ({ source, keys: [], block: nothing, at: 0 }));
	const cutter = new MergedBlocks(
		sources.map(({ blocks }) => blocks),
		blockSize,
	);
	let open: SortedRows[] = [];
	let left = limit > 0 ? limit : Number.POSITIVE_INFINITY;
	while (left > 0) {
		const merged = await mergeNext(runs, keys, left, breathe);
		if (!merged) break;
		left -= merged.rows;
		let start = 0;
		for (const end of cutter.add(merged.streams)) {
			if (end > start) open.push(merged.part(start, end));
			yield joined(open);
			open = [];
			start = end;
		}
		if (start < merged.rows) open.push(merged.part(start, merged.rows));
	}
	if (open.length > 0) yield joined(open);
}

/** The next rows of all runs: those that cannot come after a row that was not read yet. */
async function mergeNext(runs: readonly Run[], keys: RowOrder, limit: number, breathe: () => Promise<void>): Promise<Merged | undefined> {
	for (const run of runs) {
		while (run.at === run.block.rows) {
			const block = run.source.read();
			run.block = block ?? nothing;
			run.at = 0;
			run.keys = block ? keys.of(block.columns) : [];
			if (!block) break;
			await breathe();
		}
	}
	// All rows that come after the last one of this block may be behind others that were not read yet.
	let first: number | undefined;
	for (const [i, run] of runs.entries()) {
		if (run.source.rows > 0 && (first === undefined || compareLast(run, runs[first]!) < 0)) first = i;
	}
	const parts: Part[] = [];
	for (const [i, run] of runs.entries()) {
		const { block, at } = run;
		const end = first === undefined || i === first ? block.rows : endBefore(run, runs[first]!, i < first);
		if (end === at) continue;
		parts.push({ run: i, rows: slice(block, at, end) });
		run.at = end;
	}
	return parts.length === 0 ? undefined : mergeParts(parts, keys, limit, breathe);
}

/** Rows of one run. */
interface Part {
	readonly run: number;
	readonly rows: SortedRows;
}

async function mergeParts(parts: readonly Part[], keys: RowOrder, limit: number, breathe: () => Promise<void>): Promise<Merged> {
	const total = parts.reduce((sum, { rows }) => sum + rows.rows, 0);
	const rows = Math.min(total, limit);
	const streams = new Uint32Array(total);
	let at = 0;
	const ends = parts.map((part) => {
		streams.fill(part.run, at, at + part.rows.rows);
		at += part.rows.rows;
		return at;
	});
	const [only] = parts;
	if (parts.length === 1) return { rows, streams: streams.subarray(0, rows), part: (start, end) => slice(only!.rows, start, end) };
	const columns = concatRows(parts.map((part) => part.rows));
	const merging = mergeRuns(keys.of(columns), ends, rows);
	for (;;) {
		const { value: order, done } = merging.next();
		if (!done) {
			await breathe();
			continue;
		}
		const part = (start: number, end: number): SortedRows => {
			const picked = order.subarray(start, end);
			return { columns: columns.map((column) => column.gather(picked)), rows: picked.length };
		};
		return { rows, streams: order.map((row) => streams[row]!), part };
	}
}

/** Merged rows, and the run that each comes from. */
interface Merged {
	readonly rows: number;
	readonly streams: Uint32Array;
	/** The columns of some of the rows. */
	part(start: number, end: number): SortedRows;
}

function joined(parts: readonly SortedRows[]): SortedRows {
	return parts.length === 1 ? parts[0]! : { columns: concatRows(parts), rows: parts.reduce((sum, { rows }) => sum + rows, 0) };
}

/** Compares the last rows of the blocks in memory. */
function compareLast(a: Run, b: Run): number {
	return compareAcross(columnsOf(a.keys), a.block.rows - 1, columnsOf(b.keys), b.block.rows - 1, a.keys);
}

/** Where the rows end that come before the last one of `bound`; with `equal` also those that are equal to it. */
function endBefore({ keys, block, at }: Run, bound: Run, equal: boolean): number {
	const [values, limits] = [columnsOf(keys), columnsOf(bound.keys)];
	const last = bound.block.rows - 1;
	let low = at - 1;
	let high = block.rows;
	while (high - low > 1) {
		const middle = (low + high) >> 1;
		const order = compareAcross(values, middle, limits, last, keys);
		if (order < 0 || (equal && order === 0)) low = middle;
		else high = middle;
	}
	return high;
}
