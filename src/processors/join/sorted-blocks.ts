import type { Header } from "../../common/block.ts";
import { codecByName } from "../../common/compression/index.ts";
import { ColumnCodec } from "../../serialization/column-codec.ts";
import type { TemporaryData, TemporaryFile } from "../../storage/temporary-data.ts";
import type { SizeLimits } from "../descriptions.ts";
import { mergeByHeap } from "../external/heap-merge.ts";
import { mergeSortedRuns, type RowOrder, runInMemory, type SortedRows, type SortedRun } from "../external/sorted-runs.ts";
import { fits } from "../limits.ts";
import type { StoredRows } from "./right-rows.ts";
import { concatRows, mergeRuns, mergeRunsUnordered } from "../sort/merge-runs.ts";
import { blocksOf } from "../sort/merged-blocks.ts";

export interface SortedBlocksOptions {
	/** The first of the sizes at which the rows go to disk. */
	readonly limits: SizeLimits;
	/** `partial_merge_join_rows_in_right_blocks` */
	readonly blockSize: number;
	/** `join_on_disk_max_files_to_merge` */
	readonly mostFiles: number;
	/** `temporary_files_codec` */
	readonly codec: string;
}

/** All rows in order, cut into blocks. */
export type SortedBlocks = BlocksInMemory | BlocksInFile;

export interface BlocksInMemory {
	readonly kind: "memory";
	/** Rows of each block. */
	readonly sizes: readonly number[];
	/** The rows of all blocks, one after the other. */
	readonly stored: StoredRows;
}

export interface BlocksInFile {
	readonly kind: "file";
	readonly sizes: readonly number[];
	/** Bytes that may be kept of the blocks that were read. */
	readonly mostBytes: number;
	read(index: number): SortedRows;
}

type Breathe = () => Promise<void>;

/**
 * Takes sorted blocks and puts all their rows in order. From the limits on they go to files, half of what is allowed at a time, since
 * Proton leaves room for a second thread; the files are merged in the end.
 */
export class BlockSorter {
	readonly #header: Header;
	readonly #order: RowOrder;
	readonly #options: SortedBlocksOptions;
	readonly #data: TemporaryData | undefined;
	readonly #codec: ColumnCodec;
	#blocks: SortedRows[] = [];
	#runs: SortedRun[] = [];
	#rows = 0;
	#allBytes = 0;
	/** Blocks that came since the last file. */
	#blockCount = 0;
	#allRows = 0;
	/** Bytes of the rows that did not go to a file yet. */
	#bytes = 0;

	/** Without `data`, files stay in memory. */
	constructor(header: Header, order: RowOrder, options: SortedBlocksOptions, data: TemporaryData | undefined) {
		this.#header = header;
		this.#order = order;
		this.#options = options;
		this.#data = data;
		this.#codec = new ColumnCodec(header.map(({ type }) => type));
	}

	get rows(): number {
		return this.#allRows;
	}

	/** Bytes in memory. The rows of several blocks are there twice while they are merged, and that is the size that limits are for. */
	get byteSize(): number {
		const withoutFiles = this.#data ? 0 : this.#allBytes - this.#bytes;
		return withoutFiles + (this.#blockCount > 1 ? 2 : 1) * this.#bytes;
	}

	async add(block: SortedRows, bytes: number, breathe: Breathe): Promise<void> {
		this.#blocks.push(block);
		this.#blockCount++;
		this.#rows += block.rows;
		this.#bytes += bytes;
		this.#allRows += block.rows;
		this.#allBytes += bytes;
		const threads = this.#runs.length > 0 ? 2 : 1;
		if (!fits(this.#options.limits, threads * this.#rows, threads * this.#bytes)) await this.#flush(breathe);
	}

	async #flush(breathe: Breathe): Promise<void> {
		const blocks = this.#blocks.map((block) => runInMemory([block]));
		this.#blocks = [];
		this.#runs.push(await this.#write(this.#merge(blocks, breathe), this.#bytes));
		this.#rows = 0;
		this.#blockCount = 0;
		this.#bytes = 0;
	}

	#merge(runs: readonly SortedRun[], breathe: Breathe): AsyncIterable<SortedRows> {
		const merge = this.#order.unordered ? mergeByHeap : mergeSortedRuns;
		return runs.length === 1 ? allOf(runs[0]!) : merge(runs, this.#order, this.#options.blockSize, breathe);
	}

	#create(data: TemporaryData, bytes: number): TemporaryFile {
		return data.create(bytes, codecByName(this.#options.codec));
	}

	async #write(blocks: AsyncIterable<SortedRows>, bytes: number): Promise<SortedRun> {
		const data = this.#data;
		if (!data) {
			const kept: SortedRows[] = [];
			for await (const block of blocks) kept.push(block);
			return runInMemory(kept);
		}
		const file = this.#create(data, bytes);
		for await (const { columns, rows } of blocks) file.write(rows, (output) => this.#codec.write(output, columns, 0, rows));
		data.countWritten(file);
		return {
			blocks: file.blocks,
			get rows() {
				return file.rows;
			},
			read: () => this.#read(file, "next"),
		};
	}

	#read(file: TemporaryFile, index: number | "next"): SortedRows | undefined {
		const block = index === "next" ? file.read() : file.at(index);
		return block && { columns: this.#codec.read(block.input, block.rows), rows: block.rows };
	}

	/** Gives the rows in order. No block can be added any more. `onBlock` gets each block that goes to a file. */
	async finish(breathe: Breathe, onBlock: (block: SortedRows) => void): Promise<SortedBlocks> {
		if (this.#runs.length === 0) return this.#inMemory(breathe);
		if (this.#blocks.length > 0) await this.#flush(breathe);
		const { mostFiles } = this.#options;
		while (this.#runs.length > mostFiles) {
			const merged: SortedRun[] = [];
			for (let i = 0; i < this.#runs.length; i += mostFiles) {
				merged.push(await this.#write(this.#merge(this.#runs.slice(i, i + mostFiles), breathe), 0));
			}
			this.#runs = merged;
		}
		if (this.#runs.length > 1) this.#data?.countMerge();
		return this.#inFile(this.#merge(this.#runs, breathe), onBlock);
	}

	/** The columns get one row more, with the default values. */
	async #inMemory(breathe: Breathe): Promise<BlocksInMemory> {
		const header = this.#header;
		const blocks = this.#blocks;
		this.#blocks = [];
		const last = { columns: header.map(({ type }) => type.fillers(1).full()) };
		const ends: number[] = [];
		let rows = 0;
		for (const block of blocks) {
			rows += block.rows;
			ends.push(rows);
		}
		const columns = blocks.length > 0 ? concatRows([...blocks, last]) : last.columns;
		if (blocks.length < 2) return { kind: "memory", sizes: ends, stored: { header, rows, columns } };
		blocks.length = 0;
		const keys = this.#order.of(columns.map((column) => column.slice(0, rows)));
		const merging = (this.#order.unordered ? mergeRunsUnordered : mergeRuns)(keys, ends, 0);
		let step = merging.next();
		while (!step.done) {
			await breathe();
			step = merging.next();
		}
		const order = new Uint32Array(rows + 1);
		order.set(step.value);
		order[rows] = rows;
		for (const [i, column] of columns.entries()) {
			columns[i] = column.gather(order);
			await breathe();
		}
		return { kind: "memory", sizes: blocksOf(rows, this.#options.blockSize), stored: { header, rows, columns } };
	}

	/** Proton has a file for each of these blocks. */
	async #inFile(blocks: AsyncIterable<SortedRows>, onBlock: (block: SortedRows) => void): Promise<BlocksInFile> {
		const { maxBytes, maxRows } = this.#options.limits;
		const mostBytes = maxBytes || (this.#allBytes * maxRows) / this.#allRows;
		const data = this.#data;
		if (!data) {
			const kept: SortedRows[] = [];
			for await (const block of blocks) {
				onBlock(block);
				kept.push(block);
			}
			return { kind: "file", sizes: kept.map(({ rows }) => rows), mostBytes, read: (index) => kept[index]! };
		}
		const file = this.#create(data, this.#allBytes);
		for await (const block of blocks) {
			const { columns, rows } = block;
			const { packed, size } = file;
			onBlock(block);
			file.write(rows, (output) => this.#codec.write(output, columns, 0, rows));
			data.countWritten({ packed: file.packed - packed, size: file.size - size });
		}
		data.countFiles(file.blocks.length - 1);
		return { kind: "file", sizes: file.blocks, mostBytes, read: (index) => this.#read(file, index) ?? { columns: [], rows: 0 } };
	}
}

async function* allOf(run: SortedRun): AsyncGenerator<SortedRows, void> {
	for (let block = run.read(); block; block = run.read()) yield block;
}
