import type { Column } from "../../columns/index.ts";
import type { Header } from "../../common/block.ts";
import { DbError } from "../../common/errors.ts";
import type { TemporaryData } from "../../storage/temporary-data.ts";
import type { Chunk } from "../chunk.ts";
import type { JoinDescription } from "../descriptions.ts";
import { concatRows } from "../sort/merge-runs.ts";
import { plainBytes } from "./counted-size.ts";
import type { JoinProbe, JoinSide } from "./join.ts";
import { Joiner, type Pairs } from "./joiner.ts";
import { NumberList, type StoredRows } from "./right-rows.ts";
import { compareSides, SideKeys, sameKeys } from "./side-keys.ts";
import { BlockSorter, type SortedBlocks, type SortedBlocksOptions } from "./sorted-blocks.ts";

/** Throws if the right side cannot be sorted like this. */
export function checkMerge({ limits, blockSize, mostFiles }: SortedBlocksOptions): void {
	if (blockSize === 0) throw new DbError("PARAMETER_OUT_OF_BOUND", "partial_merge_join_rows_in_right_blocks cannot be zero");
	if (mostFiles < 2) throw new DbError("PARAMETER_OUT_OF_BOUND", "max_files_to_merge cannot be less than 2");
	if (limits.maxRows > 0 || limits.maxBytes > 0) return;
	throw new DbError(
		"PARAMETER_OUT_OF_BOUND",
		"No limit for MergeJoin (max_rows_in_join, max_bytes_in_join or default_max_bytes_in_join have to be set)",
	);
}

/** A block of the right side: the rows `[start, end)` of its columns. */
interface RightBlock {
	readonly columns: readonly Column[];
	readonly keys: readonly Column[];
	readonly start: number;
	readonly end: number;
}

/** Stands for the right row of a left row without a match. */
const NONE = 0xffffffff;

/** The first place from `start` on that does not come before what is looked for. It looks nearby first. */
function placeAfter(start: number, end: number, isBefore: (place: number) => boolean): number {
	let low = start - 1;
	let high = start;
	for (let step = 1; high < end && isBefore(high); step *= 2) {
		low = high;
		high += step;
	}
	high = Math.min(high, end);
	while (high - low > 1) {
		const middle = (low + high) >> 1;
		if (isBefore(middle)) low = middle;
		else high = middle;
	}
	return high;
}

const hasCondition = ({ clauses: [clause] }: JoinDescription): boolean => !!(clause!.leftCondition || clause!.rightCondition);

/**
 * `join_algorithm = 'partial_merge'`: the right side is sorted as a whole, on disk if it is too large, and the left one chunk by chunk. The
 * right side has to be finished before the first {@link probe}.
 */
export class PartialMergeSide implements JoinSide {
	readonly totalsHeader: Header;
	totals: Chunk | undefined;
	readonly #keys: SideKeys;
	readonly #sorter: BlockSorter;
	#blocks: SortedBlocks = { kind: "memory", sizes: [], stored: { header: [], rows: 0, columns: [] } };
	/** The first and the last keys of each block. */
	#bounds: readonly Column[] = [];
	/** The keys of all blocks in memory, and where the blocks start. */
	#allKeys: readonly Column[] = [];
	#starts: readonly number[] = [];
	/** Blocks that were read last, the latest one at the end. */
	readonly #read = new Map<number, { readonly block: RightBlock; readonly bytes: number }>();
	#readBytes = 0;

	/** Without `data` nothing goes to disk. */
	constructor(join: JoinDescription, right: Header, options: SortedBlocksOptions, data: TemporaryData | undefined) {
		checkMerge(options);
		this.totalsHeader = right;
		const [clause] = join.clauses;
		this.#keys = new SideKeys(right, clause!.rightKeys, clause!.rightCondition, hasCondition(join));
		this.#sorter = new BlockSorter(right, this.#keys, options, data);
	}

	get empty(): boolean {
		return this.#sorter.rows === 0;
	}

	get byteSize(): number {
		return this.#sorter.byteSize + this.#readBytes;
	}

	async add(columns: readonly Column[], rows: number, breathe: () => Promise<void>): Promise<void> {
		if (rows === 0) return;
		const full = columns.map((column) => column.full());
		const keys = this.#keys.take(full, rows);
		const order = this.#keys.sort(keys, rows);
		const sorted = full.map((column) => column.gather(order));
		await this.#sorter.add({ columns: sorted, rows }, this.#keys.byteSize(full, keys, rows), breathe);
	}

	/** To be called when all rows are there. */
	async finish(breathe: () => Promise<void>): Promise<void> {
		const bounds: { columns: Column[] }[] = [];
		const addBounds = (keys: readonly Column[], start: number, end: number): void => {
			bounds.push({ columns: keys.map((key) => key.gather(Uint32Array.of(start, end - 1))) });
		};
		const blocks = await this.#sorter.finish(breathe, ({ columns, rows }) => addBounds(this.#keys.take(columns, rows), 0, rows));
		this.#blocks = blocks;
		if (blocks.kind === "memory") {
			const { columns, rows } = blocks.stored;
			this.#allKeys = this.#keys.take(
				columns.map((column) => column.slice(0, rows)),
				rows,
			);
			const starts: number[] = [];
			let start = 0;
			for (const size of blocks.sizes) {
				starts.push(start);
				addBounds(this.#allKeys, start, start + size);
				start += size;
			}
			this.#starts = starts;
		}
		if (bounds.length > 0) this.#bounds = concatRows(bounds);
	}

	/** The rows of all blocks, if they are in memory. */
	get stored(): StoredRows | undefined {
		return this.#blocks.kind === "memory" ? this.#blocks.stored : undefined;
	}

	/** How many blocks there are. */
	get count(): number {
		return this.#blocks.sizes.length;
	}

	/** Rows of a block. */
	size(index: number): number {
		return this.#blocks.sizes[index]!;
	}

	/** Keys of which the rows `2 * i` and `2 * i + 1` are the first and the last ones of block `i`. */
	get bounds(): readonly Column[] {
		return this.#bounds;
	}

	block(index: number): RightBlock {
		const blocks = this.#blocks;
		if (blocks.kind === "memory") {
			const start = this.#starts[index]!;
			return { columns: blocks.stored.columns, keys: this.#allKeys, start, end: start + blocks.sizes[index]! };
		}
		const known = this.#read.get(index);
		if (known) {
			this.#read.delete(index);
			this.#read.set(index, known);
			return known.block;
		}
		const { columns, rows } = blocks.read(index);
		const block = { columns, keys: this.#keys.take(columns, rows), start: 0, end: rows };
		const bytes = columns.reduce((sum, column) => sum + plainBytes(column), 0);
		this.#read.set(index, { block, bytes });
		this.#readBytes += bytes;
		for (const [oldest, { bytes }] of this.#read) {
			if (this.#readBytes <= blocks.mostBytes || oldest === index) break;
			this.#read.delete(oldest);
			this.#readBytes -= bytes;
		}
		return block;
	}

	probe(join: JoinDescription, left: Header): JoinProbe {
		return new PartialMergeProbe(this, join, left);
	}
}

/** Rows out of several blocks that are needed for one chunk of the result. */
class PickedRows implements StoredRows {
	readonly header: Header;
	rows = 0;
	columns: readonly Column[] = [];
	#parts: { readonly columns: readonly Column[] }[] = [];

	constructor(header: Header) {
		this.header = header;
	}

	/** Takes rows of a block, and puts their numbers here in the place of those that they have in the block. */
	add({ columns }: RightBlock, rows: Uint32Array): void {
		const picked = rows.includes(NONE) ? rows.filter((row) => row !== NONE) : rows;
		if (picked.length === 0) return;
		this.#parts.push({ columns: columns.map((column) => column.gather(picked)) });
		for (let i = 0; i < rows.length; i++) if (rows[i] !== NONE) rows[i] = this.rows++;
	}

	/** To be called when all rows for the chunk are there. */
	finish(): void {
		this.columns = concatRows([...this.#parts, { columns: this.header.map(({ type }) => type.fillers(1).full()) }]);
		this.#parts = [];
	}

	clear(): void {
		this.rows = 0;
		this.columns = [];
	}
}

/** Rows of the left side in the order of their keys. */
interface SortedLeft {
	readonly keys: readonly Column[];
	readonly order: Uint32Array;
}

class PartialMergeProbe implements JoinProbe {
	readonly #side: PartialMergeSide;
	readonly #join: JoinDescription;
	readonly #keys: SideKeys;
	/** The rows of the right side for the next chunk; nothing if all are in memory. */
	readonly #picked: PickedRows | undefined;
	readonly #joiner: Joiner;
	/** Rows of each block that have a match, for `RIGHT` and `FULL`. */
	readonly #used: Uint8Array[] | undefined;
	#left = new NumberList();
	#right = new NumberList();
	/** The first pair with a row of the block that is at work now. */
	#from = 0;

	constructor(side: PartialMergeSide, join: JoinDescription, left: Header) {
		this.#side = side;
		this.#join = join;
		this.#picked = side.stored ? undefined : new PickedRows(side.totalsHeader);
		this.#joiner = new Joiner(side.stored ?? this.#picked!, join, left, true);
		const [clause] = join.clauses;
		this.#keys = new SideKeys(left, clause!.leftKeys, clause!.leftCondition, hasCondition(join));
		if (join.kind === "right" || join.kind === "full") {
			this.#used = Array.from({ length: side.count }, (_, i) => new Uint8Array(side.size(i)));
		}
	}

	*join(chunk: Chunk): Iterable<Chunk> {
		const keys = this.#keys.take(chunk.columns, chunk.rows);
		let given = false;
		for (const pairs of this.#pairs({ keys, order: this.#keys.sort(keys, chunk.rows) })) {
			given = true;
			yield this.#joiner.combine(chunk, pairs);
			this.#picked?.clear();
		}
		if (!given && chunk.context) {
			this.#picked?.finish();
			yield this.#joiner.combine(chunk, { left: new Uint32Array(0), right: new Uint32Array(0), count: 0 });
		}
	}

	/** Puts each of the rows `[from, to)` of the left side together with each of the rows `[start, end)` of the right one. */
	#add(rows: Uint32Array, start: number, end: number): void {
		for (let right = start; right < end; right++) {
			if (rows.length === 1) {
				this.#left.push(rows[0]!);
				this.#right.push(right);
				continue;
			}
			this.#left.extend(rows.length).set(rows);
			this.#right.extend(rows.length).fill(right);
		}
	}

	#addAlone(rows: Uint32Array): void {
		if (rows.length > 0) this.#add(rows, NONE, NONE + 1);
	}

	/** To be called before rows of another block are added, and at the end. */
	#leave(block: RightBlock | undefined): void {
		if (block && this.#from < this.#right.length) this.#picked?.add(block, this.#right.items.subarray(this.#from));
		this.#from = this.#right.length;
	}

	#take(): Pairs {
		const pairs = { left: this.#left.items, right: this.#right.items, count: this.#left.length };
		this.#picked?.finish();
		const none = this.#joiner.right.rows;
		if (this.#join.kind !== "inner") for (let i = 0; i < pairs.count; i++) if (pairs.right[i] === NONE) pairs.right[i] = none;
		this.#left = new NumberList();
		this.#right = new NumberList();
		this.#from = 0;
		return pairs;
	}

	/** Walks through both sides at the same time and gives the pairs of rows with equal keys. */
	*#pairs({ keys, order }: SortedLeft): Generator<Pairs, void> {
		const { kind, strictness, maxBlockSize } = this.#join;
		const all = strictness === "all";
		const keepsLeft = kind === "full" || (kind === "left" && strictness !== "semi");
		const limit = maxBlockSize || Number.POSITIVE_INFINITY;
		const side = this.#side;
		const sameLeft = sameKeys(keys);
		const compareBounds = compareSides(keys, side.bounds, []);
		let i = 0;
		/** So many rows from `i` on have the same keys, and have found rows already. More of them may be in the next block. */
		let matched = 0;
		for (let index = 0; index < side.count && i < order.length; index++) {
			if (compareBounds(order[order.length - 1]!, 2 * index) < 0) break;
			if (compareBounds(order[i]!, 2 * index + 1) > 0) continue;
			const block = side.block(index);
			const { start, end } = block;
			const compare = compareSides(keys, block.keys, []);
			const sameRight = sameKeys(block.keys);
			const used = this.#used?.[index];
			let j = start;
			while (i < order.length && j < end) {
				const row = order[i]!;
				const difference = compare(row, j);
				if (difference < 0) {
					if (matched > 0) {
						i += matched;
						matched = 0;
						continue;
					}
					const right = j;
					const next = placeAfter(i + 1, order.length, (place) => compare(order[place]!, right) < 0);
					if (keepsLeft) this.#addAlone(order.subarray(i, next));
					i = next;
					continue;
				}
				if (difference > 0) {
					j = placeAfter(j + 1, end, (place) => compare(row, place) > 0);
					continue;
				}
				const leftEnd = matched > 0 ? i + matched : placeAfter(i + 1, order.length, (place) => sameLeft(row, order[place]!));
				const first = j;
				let rightEnd = placeAfter(j + 1, end, (place) => sameRight(first, place));
				const rows = order.subarray(i, leftEnd);
				if (!all) {
					this.#add(rows, j, j + 1);
					i = leftEnd;
					j = rightEnd;
					continue;
				}
				const room = Math.max(limit - this.#left.length, 0);
				const isCut = rows.length * (rightEnd - j) > room;
				if (isCut) rightEnd = j + Math.max(Math.floor(room / rows.length), 1);
				this.#add(rows, j, rightEnd);
				used?.fill(1, j - start, rightEnd - start);
				j = rightEnd;
				matched = rows.length;
				if (!isCut) continue;
				this.#leave(block);
				yield this.#take();
				// Proton sorts the rest of a chunk again before it goes on, and rows with the same key may change places then.
				const again = this.#keys.sort(
					keys.map((key) => key.gather(order)),
					order.length,
				);
				order.set(again.map((at) => order[at]!));
			}
			this.#leave(block);
		}
		if (keepsLeft) this.#addAlone(order.subarray(i + matched));
		if (this.#left.length > 0) yield this.#take();
	}

	*unmatched(): Iterable<Chunk> {
		if (!this.#used) return;
		for (const [index, used] of this.#used.entries()) {
			const block = this.#side.block(index);
			for (let row = 0; row < used.length; row++) if (used[row] === 0) this.#right.push(block.start + row);
			this.#leave(block);
			if (this.#right.length >= this.#join.unmatchedBlockSize || index === this.#used.length - 1) {
				if (this.#right.length === 0) return;
				yield this.#joiner.alone(this.#take().right);
				this.#picked?.clear();
			}
		}
	}
}
