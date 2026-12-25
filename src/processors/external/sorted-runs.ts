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

/** A sorted run of which one block at a time is in memory. */
interface Run {
	/** Reads the next block. */
	readonly read: () => SortedRows | undefined;
	/** Rows that come after the block in memory. */
	readonly rowsLeft: () => number;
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
	async *merge(rest: readonly SortedRows[], breathe: () => Promise<void>): AsyncGenerator<SortedRows, void> {
		this.#data.countMerge();
		this.#data.log("information", "MergeSortingTransform", `There are ${this.count} temporary sorted parts to merge`);
		const blocks = rest.values();
		const restSizes = rest.map(({ rows }) => rows);
		let restLeft = restSizes.reduce((sum, rows) => sum + rows, 0);
		const runs = this.#files.map((file): Run => {
			const read = (): SortedRows | undefined => {
				const block = file.read();
				return block && { columns: this.#codec.read(block.input, block.rows), rows: block.rows };
			};
			return { read, rowsLeft: () => file.rows, keys: [], block: nothing, at: 0 };
		});
		const read = (): SortedRows | undefined => {
			const { value } = blocks.next();
			restLeft -= value?.rows ?? 0;
			return value;
		};
		runs.push({ read, rowsLeft: () => restLeft, keys: [], block: nothing, at: 0 });
		const cutter = new MergedBlocks([...this.#files.map(({ blocks }) => blocks), restSizes], this.#blockSize);
		let open: SortedRows[] = [];
		let left = this.#limit > 0 ? this.#limit : Number.POSITIVE_INFINITY;
		while (left > 0) {
			const merged = await this.#next(runs, left, breathe);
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
	async #next(runs: readonly Run[], limit: number, breathe: () => Promise<void>): Promise<Merged | undefined> {
		for (const run of runs) {
			while (run.at === run.block.rows) {
				const block = run.read();
				run.block = block ?? nothing;
				run.at = 0;
				run.keys = block ? this.#keys.of(block.columns) : [];
				if (!block) break;
				await breathe();
			}
		}
		// All rows that come after the last one of this block may be behind others that were not read yet.
		let first: number | undefined;
		for (const [i, run] of runs.entries()) {
			if (run.rowsLeft() > 0 && (first === undefined || compareLast(run, runs[first]!) < 0)) first = i;
		}
		const parts: { readonly run: number; readonly rows: SortedRows }[] = [];
		for (const [i, run] of runs.entries()) {
			const { block, at } = run;
			const end = first === undefined || i === first ? block.rows : endBefore(run, runs[first]!, i < first);
			if (end === at) continue;
			parts.push({ run: i, rows: slice(block, at, end) });
			run.at = end;
		}
		return parts.length === 0 ? undefined : this.#merge(parts, limit, breathe);
	}

	async #merge(
		parts: readonly { readonly run: number; readonly rows: SortedRows }[],
		limit: number,
		breathe: () => Promise<void>,
	): Promise<Merged> {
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
		const merging = mergeRuns(this.#keys.of(columns), ends, rows);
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
