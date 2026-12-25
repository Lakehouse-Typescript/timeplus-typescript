import { type Column, ColumnVector } from "../../columns/index.ts";
import { maskRows } from "../../columns/loops.ts";
import { Block, type Header, type NameAndType } from "../../common/block.ts";
import type { Throttler } from "../../common/throttler.ts";
import { whenReady } from "../../functions/not-ready.ts";
import type { ActionsDag } from "../../interpreter/actions.ts";
import type { QueryContext } from "../../interpreter/context.ts";
import { rowFilter } from "../../processors/filter.ts";
import type { DataType } from "../../types/index.ts";
import type { ColumnsDescription } from "../columns.ts";
import type { Files } from "../files.ts";
import { concatBlocks, filterRows, gatherRows, reversedRows, runActions } from "./blocks.ts";
import type { MarkRange } from "./marks.ts";
import type { SortedInput } from "./merge-rows.ts";
import type { DataPart } from "./part.ts";
import { PartReader, type PartReaderOptions } from "./part-reader.ts";
import type { SelectedPart } from "./select.ts";
import { partColumns, ROW_EXISTS, valueOfPart } from "./virtuals.ts";

/** Computes something from columns and leaves the rows for which one of the results is true. */
export interface ReadFilter {
	readonly actions: ActionsDag;
	readonly column: string;
}

/** What to read of each part, and how. */
export interface ReadPlan {
	readonly context: QueryContext;
	/** Columns of the table as they are now. */
	readonly columns: ColumnsDescription;
	/** Columns, subcolumns and virtual columns. Those that {@link filters} need are read first, the others only where rows are left. */
	readonly names: readonly string[];
	readonly virtuals: ReadonlyMap<string, DataType>;
	/** Applied one after the other. */
	readonly filters: readonly ReadFilter[];
	/** Columns that must be there in the end even if a filter takes them. */
	readonly keep: ReadonlySet<string>;
	/** Also gives rows that were deleted but are still in their part. */
	readonly withDeleted: boolean;
	readonly sampleFactor: number;
	/** The shard of the stream that the parts belong to. */
	readonly shard: number;
	readonly maxRows: number;
	/** 0 for no limit. */
	readonly maxBytes: number;
	/** The same for the largest of the columns. It can make blocks smaller than a granule. */
	readonly maxColumnBytes?: number | undefined;
	/** How fast files may be read. */
	readonly limitOf?: ((files: Files) => Throttler | undefined) | undefined;
	/** Starts with small blocks, since the query may have enough rows soon. */
	readonly startsSmall: boolean;
	/** From the last row to the first. */
	readonly reversed: boolean;
	/** New names of columns that a part has under older names. */
	readonly renames?: ((part: DataPart) => ReadonlyMap<string, string> | undefined) | undefined;
	/** Told about all rows that are read, before any are left out. */
	readonly onRead: (rows: number, bytes: number) => void;
}

/** Reads columns of a table and virtual ones from granules of one part. */
class ColumnsReader {
	readonly #part: DataPart;
	readonly #index: number;
	readonly #plan: ReadPlan;
	readonly #reader: PartReader | undefined;
	readonly #names: readonly string[];

	constructor({ part, index }: SelectedPart, names: readonly string[], plan: ReadPlan, onFileRead?: PartReaderOptions["onFileRead"]) {
		const { virtuals, columns, context } = plan;
		const stored = names.filter((name) => !virtuals.has(name) || (name === ROW_EXISTS && part.column(name)));
		const others = virtuals.has(ROW_EXISTS) ? [{ name: ROW_EXISTS, type: virtuals.get(ROW_EXISTS)! }] : [];
		this.#part = part;
		this.#index = index;
		this.#plan = plan;
		this.#names = names;
		const options = { columns, context, others, renames: plan.renames?.(part), onFileRead };
		this.#reader = stored.length > 0 ? new PartReader(part, stored, options) : undefined;
	}

	#virtual(name: string, type: DataType, begin: number, rows: number): Column {
		if (name === "_part_offset") {
			const first = this.#part.granularity.start(begin);
			return new ColumnVector(
				"u64",
				BigUint64Array.from({ length: rows }, (_, row) => BigInt(first + row)),
			);
		}
		const same = (value: number | bigint): Column => type.constant(value, rows).full();
		if (partColumns.has(name)) return type.constant(valueOfPart(name, this.#part), rows).full();
		if (name === "_part_index") return same(BigInt(this.#index));
		if (name === "_tp_shard") return same(this.#plan.shard);
		return same(name === "_sample_factor" ? this.#plan.sampleFactor : 1);
	}

	read(begin: number, end: number): Block {
		const rows = this.#part.granularity.rowsIn(begin, end);
		const stored = this.#reader?.read(begin, end);
		const columns = this.#names.map((name) => {
			const found = stored?.find(name);
			if (found) return found;
			const type = this.#plan.virtuals.get(name)!;
			return { name, type, column: this.#virtual(name, type, begin, rows) };
		});
		return new Block(columns, rows);
	}

	close(): void {
		this.#reader?.close();
	}
}

const valueSize = (type: DataType | undefined): number => {
	const column = type?.createColumn();
	return column instanceof ColumnVector ? column.data.BYTES_PER_ELEMENT : 0;
};

export const bytesOf = (block: Block): number => block.columns.reduce((total, { column }) => total + column.byteSize(), 0);

/** Runs a filter over a block. Gives nothing if no row is left, or else the block and which rows are left if not all are. */
function applyFilter(
	block: Block,
	{ actions, column }: ReadFilter,
	keep: ReadonlySet<string>,
): { block: Block; mask?: Uint8Array } | undefined {
	const result = runActions(actions, block);
	const kept = block.columns.filter(({ name }) => keep.has(name) && !result.find(name));
	const all = kept.length > 0 ? new Block([...result.columns, ...kept], block.rows) : result;
	const { mask, count } = rowFilter(all.find(column)!.column);
	if (count === 0) return undefined;
	return count === block.rows ? { block: all } : { block: filterRows(all, mask, count), mask };
}

/** Leaves the rows of `rows` that a mask has a value for; without `rows` those are all. */
function maskedRows(mask: Uint8Array, count: number, rows: Int32Array | undefined): Int32Array {
	const result = new Int32Array(maskRows(mask, count).buffer);
	if (rows) for (let i = 0; i < count; i++) result[i] = rows[result[i]!]!;
	return result;
}

/** How many rows a block of a part should have. */
function rowsOfBlock(part: DataPart, { names, maxRows, maxBytes }: Pick<ReadPlan, "names" | "maxRows" | "maxBytes">): number {
	const sizes = part.columnSizes;
	const bytes = names.reduce((total, name) => total + (sizes.get(name)?.uncompressed ?? 0), 0);
	return maxBytes > 0 && bytes > 0 && part.rows > 0 ? Math.min(maxRows, Math.floor(maxBytes / (bytes / part.rows))) : maxRows;
}

/** Takes the granules of the next block from the last of some ranges. */
function takeBlock(ranges: MarkRange[], { granularity }: DataPart, wanted: number, most: number, reversed: boolean): MarkRange | undefined {
	const range = ranges.at(-1);
	if (!range) return undefined;
	const { begin, end } = range;
	let count = 1;
	// A block ends with the granule whose end is the nearest to what is wanted.
	for (let rows = granularity.rowsOf(reversed ? end - 1 : begin); count < end - begin && count < most; count++) {
		const next = granularity.rowsOf(reversed ? end - 1 - count : begin + count);
		if (rows + next / 2 > wanted) break;
		rows += next;
	}
	if (count === end - begin) {
		ranges.pop();
		return range;
	}
	const middle = reversed ? end - count : begin + count;
	ranges[ranges.length - 1] = reversed ? { begin, end: middle } : { begin: middle, end };
	return reversed ? { begin: middle, end } : { begin, end: middle };
}

/** The granules of each block that a {@link PartStream} would give. */
export function blocksOf({ part, ranges }: SelectedPart, plan: Omit<ReadPlan, "onRead">): MarkRange[] {
	const left = ranges.toReversed();
	const wanted = rowsOfBlock(part, plan);
	const blocks: MarkRange[] = [];
	for (let block = takeBlock(left, part, wanted, Infinity, false); block; block = takeBlock(left, part, wanted, Infinity, false)) {
		blocks.push(block);
	}
	return blocks;
}

/** Gives the rows of some granules of a part, block by block. */
export class PartStream implements SortedInput {
	readonly part: DataPart;
	readonly #plan: ReadPlan;
	readonly #ranges: MarkRange[];
	/** What the filters need, if there are any. */
	readonly #first: ColumnsReader | undefined;
	readonly #rest: ColumnsReader | undefined;
	readonly #skipsDeleted: boolean;
	/** Nobody after the check for deleted rows wants to know about them. */
	readonly #dropsFlags: boolean;
	/** Rows that a block should have by its size in bytes and by the setting. */
	readonly #wanted: number;
	/** Rows for which the largest column has the size that is wanted. */
	#rowsOfColumn = Number.POSITIVE_INFINITY;
	/** Rows of a slice, if granules have more than are wanted, and what is left of the last block. */
	#sliceRows = 0;
	#left: Block | undefined;
	#granules: number;
	/** How fast the files may be read, if there is a limit, and what was read since the last pause. */
	readonly #limit: Throttler | undefined;
	#fileBytes = 0;
	/** The granules of a block that could not be made at the first attempt, because something has to wait. */
	#pending: MarkRange | undefined;
	/** What was read for the block that is being made. */
	#rows = 0;
	#bytes = 0;

	constructor(selected: SelectedPart, plan: ReadPlan) {
		const { part, ranges } = selected;
		const { filters, names, withDeleted, reversed, startsSmall } = plan;
		this.part = part;
		this.#plan = plan;
		this.#ranges = reversed ? [...ranges] : ranges.toReversed();
		this.#skipsDeleted = !withDeleted && part.column(ROW_EXISTS) !== undefined;
		const isUsed = names.includes(ROW_EXISTS) || filters.some(({ actions }) => actions.requiredNames.includes(ROW_EXISTS));
		this.#dropsFlags = !isUsed;
		const needed = new Set(filters.flatMap(({ actions }) => actions.requiredNames));
		if (this.#skipsDeleted) needed.add(ROW_EXISTS);
		const first = names.filter((name) => needed.has(name));
		if (this.#skipsDeleted && !names.includes(ROW_EXISTS)) first.push(ROW_EXISTS);
		const isFiltered = this.#skipsDeleted || filters.length > 0;
		this.#limit = part.inMemory ? undefined : plan.limitOf?.(part.files);
		const onFileRead = this.#limit && ((count: number): void => void (this.#fileBytes += count));
		if (isFiltered) this.#first = new ColumnsReader(selected, first, plan, onFileRead);
		const rest = isFiltered ? names.filter((name) => !needed.has(name)) : names;
		if (rest.length > 0 || !isFiltered) this.#rest = new ColumnsReader(selected, rest, plan, onFileRead);
		this.#wanted = rowsOfBlock(part, plan);
		this.#granules = startsSmall ? 1 : Number.POSITIVE_INFINITY;
		if (this.#maxColumnBytes > 0) {
			const typeOf = (name: string): DataType | undefined => plan.columns.get(name)?.type ?? plan.virtuals.get(name);
			// Parts do not know everything, and then only values of a fixed size count.
			const sizes = part.columnSizes;
			const known = names.map((name) => Math.floor((sizes.get(name)?.uncompressed ?? 0) / part.rows) || valueSize(typeOf(name)));
			this.#limitRows(Math.max(1, ...known));
		}
	}

	/** Without a size for the whole block, sizes are of no interest. */
	get #maxColumnBytes(): number {
		return this.#plan.maxBytes > 0 ? (this.#plan.maxColumnBytes ?? 0) : 0;
	}

	/** Takes over how many bytes a row has in the largest column. */
	#limitRows(bytes: number): void {
		if (bytes > 0) this.#rowsOfColumn = Math.max(1, Math.floor(this.#maxColumnBytes / bytes));
	}

	/** Compact parts are read by whole granules, and only their blocks tell how large the columns are. */
	#measure({ columns, rows }: Block, granule: number): void {
		if (this.part.isCompact) this.#limitRows(Math.max(...columns.map(({ column }) => column.byteSize())) / rows);
		else if (this.#rowsOfColumn >= granule) this.#sliceRows = 0;
		// The size is meant for the rows that are read, also if a filter leaves few of them.
		else this.#sliceRows = Math.max(1, Math.round((this.#rowsOfColumn * rows) / this.#rows));
	}

	#slice(block: Block): Block {
		const most = this.#sliceRows;
		const isLast = most === 0 || block.rows <= most;
		this.#left = isLast ? undefined : block.slice(most, block.rows);
		return isLast ? block : block.slice(0, most);
	}

	/** The granules of the next block. */
	#nextRange(): MarkRange | undefined {
		const range = takeBlock(this.#ranges, this.part, Math.min(this.#wanted, this.#rowsOfColumn), this.#granules, this.#plan.reversed);
		if (range && this.#granules < Number.POSITIVE_INFINITY) this.#granules *= 2;
		return range;
	}

	/** Reads the other columns only from granules that have rows left. */
	#readRest(begin: number, end: number, rows: Int32Array): Block {
		const { granularity } = this.part;
		const rest = this.#rest!;
		const base = granularity.start(begin);
		const blocks: Block[] = [];
		let mark = begin;
		for (let i = 0; i < rows.length; ) {
			mark = granularity.markOf(base + rows[i]!);
			const from = mark;
			const start = granularity.start(from) - base;
			const firstRow = i;
			// Goes on for as long as the next granule has rows too.
			for (; mark < end; mark++) {
				const limit = granularity.start(mark) - base + granularity.rowsOf(mark);
				const before = i;
				while (i < rows.length && rows[i]! < limit) i++;
				if (i === before) break;
			}
			const block = rest.read(from, mark);
			this.#bytes += bytesOf(block);
			const count = i - firstRow;
			blocks.push(
				count === block.rows
					? block
					: gatherRows(
							block,
							rows.subarray(firstRow, i).map((row) => row - start),
						),
			);
		}
		return concatBlocks(blocks);
	}

	/** Gives nothing if no row is left. */
	#read({ begin, end }: MarkRange): Block | undefined {
		const { filters, keep } = this.#plan;
		let block = (this.#first ?? this.#rest!).read(begin, end);
		this.#rows = block.rows;
		this.#bytes = bytesOf(block);
		if (!this.#first) return block;
		let rows: Int32Array | undefined;
		if (this.#skipsDeleted) {
			const { mask, count } = rowFilter(block.find(ROW_EXISTS)!.column);
			if (count === 0) return undefined;
			if (count < block.rows) {
				rows = maskedRows(mask, count, undefined);
				block = filterRows(block, mask, count);
			}
			if (this.#dropsFlags)
				block = new Block(
					block.columns.filter(({ name }) => name !== ROW_EXISTS),
					block.rows,
				);
		}
		for (const filter of filters) {
			const left = applyFilter(block, filter, keep);
			if (!left) return undefined;
			block = left.block;
			if (left.mask) rows = maskedRows(left.mask, block.rows, rows);
		}
		if (!this.#rest) return block;
		if (rows) return new Block([...block.columns, ...this.#readRest(begin, end, rows).columns], block.rows);
		const rest = this.#rest.read(begin, end);
		this.#bytes += bytesOf(rest);
		return new Block([...block.columns, ...rest.columns], block.rows);
	}

	/** The next block, or one without rows and columns if none of its rows are left. */
	next(): Block | undefined | Promise<Block | undefined> {
		const block = whenReady(() => this.#next());
		return this.#limit && block ? this.#slowly(block, this.#limit) : block;
	}

	async #slowly(block: ReturnType<PartStream["next"]>, limit: Throttler): Promise<Block | undefined> {
		const made = await block;
		const { counters, abort } = this.#plan.context;
		const bytes = this.#fileBytes;
		this.#fileBytes = 0;
		await limit.pass(bytes, counters, abort.signal);
		return made;
	}

	#next(): Block | undefined {
		if (this.#left) return this.#slice(this.#left);
		const range = this.#pending ?? this.#nextRange();
		if (!range) return undefined;
		this.#pending = range;
		const block = this.#read(range) ?? new Block([], 0);
		this.#pending = undefined;
		this.#plan.onRead(this.#rows, this.#bytes);
		if (this.#maxColumnBytes > 0 && block.rows > 0) this.#measure(block, this.part.granularity.rowsOf(range.begin));
		return this.#slice(this.#plan.reversed && block.rows > 1 ? reversedRows(block) : block);
	}

	close(): void {
		this.#first?.close();
		this.#rest?.close();
	}
}

/** Names and types that blocks have after some filters. */
export function headerAfter(header: Header, filters: readonly ReadFilter[], keep: ReadonlySet<string>): Header {
	let result = header;
	for (const { actions } of filters) {
		const block = new Block(
			result.map(({ name, type }) => ({ name, type, column: type.createColumn() })),
			0,
		);
		const next: NameAndType[] = [...runActions(actions, block).header];
		result = [...next, ...result.filter(({ name }) => keep.has(name) && !next.some((column) => column.name === name))];
	}
	return result.map(({ name, type }) => ({ name, type }));
}
