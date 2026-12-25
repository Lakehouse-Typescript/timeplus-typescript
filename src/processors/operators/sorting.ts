import { type Column, ColumnConst, ColumnLate } from "../../columns/index.ts";
import type { Header } from "../../common/block.ts";
import type { TemporaryData } from "../../storage/temporary-data.ts";
import { decidingColumns } from "../any-order.ts";
import { Chunk } from "../chunk.ts";
import type { SortDescription } from "../descriptions.ts";
import { type SortedRows, SortedRuns } from "../external/sorted-runs.ts";
import { checkSize } from "../limits.ts";
import { SortMemory } from "../memory.ts";
import { GeneratorOperator, type Operator } from "../operator.ts";
import { compareAcross } from "../sort/compare.ts";
import { concatRows, mergeRuns, mergeRunsUnordered, SortKeys } from "../sort/merge-runs.ts";
import { blocksOf, mergedBlocks, unionBelow } from "../sort/merged-blocks.ts";
import { sortPermutation, type Ties } from "../sort/permutation.ts";
import { MOST_FIRST_ROWS } from "../sort/top.ts";
import type { SortingSettings } from "../steps/sorting.ts";

/** From this limit on, rows that come after the limit of an earlier chunk are left out before a chunk is sorted. */
const FILTER_FROM = 1500;
/** Up to this number of rows the order of equal rows is that of Proton for all types; beyond it that takes too long. */
const EXACT_UP_TO = 1 << 20;

/** Rows in a chunk while they are sorted: only columns that are not the same in all rows. */
interface Rows extends SortedRows {
	/** Columns that have one value in this chunk, though the header does not say so. */
	readonly constant?: readonly boolean[];
}

/** `ORDER BY`. Without a known order it sorts chunks as they come and merges them at the end. */
export class SortingTransform extends GeneratorOperator {
	readonly name: string;
	readonly #input: Operator;
	/** Columns that are not constant. */
	readonly #varying: readonly number[];
	readonly #constants: (Column | undefined)[] = [];
	readonly #keys: SortKeys;
	/** The number of keys with those that are constant. */
	readonly #keyCount: number;
	readonly #known: SortKeys;
	readonly #limit: number;
	readonly #settings: SortingSettings;
	readonly #ties: Ties;
	#rowsRead = 0;
	readonly #memory: SortMemory;
	/** Files for rows; asked for when they are needed first. */
	#data: TemporaryData | undefined;

	/** `known` is a prefix of `order` that rows are sorted by already. */
	constructor(input: Operator, order: SortDescription, known: SortDescription, limit: number, settings: SortingSettings) {
		super(input.header, [input]);
		this.name = known.length > 0 ? "FinishSortingTransform" : "MergeSortingTransform";
		this.#input = input;
		const { header } = input;
		this.#varying = header.flatMap(({ constant }, i) => (constant ? [] : [i]));
		const varies = ({ name }: { readonly name: string }): boolean => header.find((column) => column.name === name)?.constant === undefined;
		const rest: Header = this.#varying.map((i) => header[i]!);
		this.#keys = new SortKeys(order.filter(varies), rest);
		this.#keyCount = order.length;
		this.#ties = { areSame: this.#keys.haveAll };
		this.#known = new SortKeys(known.filter(varies), rest);
		this.#limit = limit;
		this.#settings = settings;
		this.#memory = new SortMemory(limit, settings);
		this.heldBytes = () => this.#memory.bytes;
		const deciding = known.length === 0 && decidingColumns(order, settings);
		if (deciding) input.allowAnyOrder(deciding);
		const [first, ...others] = order.filter(varies);
		if (deciding && first && limit > 0 && limit <= MOST_FIRST_ROWS && settings.externalFrom === 0) {
			// The first key is looked at in all rows, others only where those before are equal.
			const early = new Set([first, ...others.filter(({ collator }) => collator)].map(({ name }) => name));
			input.allowLate(new Set(rest.flatMap(({ name }) => (early.has(name) ? [] : [name]))));
		}
	}

	/** Rows that came in, for `rows_before_limit_at_least`. */
	get rowsRead(): number {
		return this.#rowsRead;
	}

	#take(chunk: Chunk): Rows {
		this.#rowsRead += chunk.rows;
		if (this.#constants.length === 0) {
			for (const [i, { constant }] of this.header.entries())
				this.#constants.push(constant ? chunk.columns[i]!.slice(0, 1).full() : undefined);
		}
		const columns = this.#varying.map((i) => chunk.columns[i]!);
		return {
			columns: columns.map((column) => (column instanceof ColumnLate ? column : column.full())),
			rows: chunk.rows,
			constant: columns.map(({ isConst }) => isConst),
		};
	}

	override close(): void {
		this.#data?.close();
		super.close();
	}

	#give({ columns, rows }: SortedRows): Chunk {
		const all = this.#constants.map((constant): Column | undefined => constant && new ColumnConst(constant, rows));
		for (const [i, position] of this.#varying.entries()) all[position] = columns[i];
		return new Chunk(all as Column[], rows);
	}

	/** Sorts the rows of one chunk. Only the first ones are kept if there is a limit. */
	#sort({ columns, rows, constant }: Rows): Rows {
		const keys = this.#keys.of(columns.map((column, i) => (constant?.[i] ? new ColumnConst(column.slice(0, 1), rows) : column)));
		const order = sortPermutation(keys, rows, this.#limit, this.#keyCount, this.#ties);
		return { columns: columns.map((column) => (order ? column.gather(order) : column.full())), rows: order?.length ?? rows };
	}

	/** Tells which rows come before the last row of `best`. */
	#before(best: Rows, { columns, rows }: Rows): { mask: Uint8Array; count: number } {
		const last = this.#limit - 1;
		const keys = this.#keys.of(columns);
		const bound = this.#keys.of(best.columns).map(({ column }) => column);
		const values = keys.map(({ column }) => column);
		const mask = new Uint8Array(rows);
		let count = 0;
		for (let row = 0; row < rows; row++) {
			if (compareAcross(values, row, bound, last, keys) >= 0) continue;
			mask[row] = 1;
			count++;
		}
		return { mask, count };
	}

	/** With `streams`, the numbers of the streams that the chunks came from, the blocks are those of a merge of sorted streams. */
	async *#merge(chunks: readonly Rows[], streams?: readonly number[]): AsyncGenerator<Chunk, void> {
		for await (const rows of this.#merged(chunks, streams)) yield this.#give(rows);
	}

	async *#merged(chunks: readonly Rows[], streams?: readonly number[]): AsyncGenerator<SortedRows, void> {
		if (chunks.length === 0) return;
		if (chunks.length === 1) {
			yield chunks[0]!;
			return;
		}
		const { columns, order } = await this.#mergeOrder(chunks);
		let start = 0;
		for (const end of this.#blocks(chunks, order, streams)) {
			const rows = order.subarray(start, end);
			start = end;
			yield { columns: columns.map((column) => column.gather(rows)), rows: rows.length };
		}
	}

	/** Where the blocks of merged rows end. */
	#blocks(chunks: readonly Rows[], order: Uint32Array, streams: readonly number[] | undefined): number[] {
		const { maxBlockSize } = this.#settings;
		if (!streams?.some((stream) => stream !== streams[0])) {
			return Array.from({ length: Math.ceil(order.length / maxBlockSize) }, (_, i) => Math.min((i + 1) * maxBlockSize, order.length));
		}
		const chunksOf: number[][] = [];
		const origins = new Uint32Array(chunks.reduce((total, { rows }) => total + rows, 0));
		let row = 0;
		for (const [i, { rows }] of chunks.entries()) {
			const stream = streams[i]!;
			(chunksOf[stream] ??= []).push(rows);
			origins.fill(stream, row, (row += rows));
		}
		// A stream of one chunk gives it as it is.
		const blocks = Array.from(chunksOf, (sizes = []) => {
			const rows = sizes.reduce((total, size) => total + size, 0);
			return sizes.length === 1 ? sizes : blocksOf(this.#limit > 0 ? Math.min(rows, this.#limit) : rows, maxBlockSize);
		});
		return mergedBlocks(
			order.map((from) => origins[from]!),
			blocks,
			maxBlockSize,
		);
	}

	async #mergeOrder(chunks: readonly Rows[]): Promise<{ columns: readonly Column[]; order: Uint32Array }> {
		const columns = concatRows(chunks);
		let end = 0;
		const ends = chunks.map(({ rows }) => (end += rows));
		const merge = this.#keys.unordered && end <= EXACT_UP_TO ? mergeRunsUnordered : mergeRuns;
		const merging = merge(this.#keys.of(columns), ends, this.#limit);
		for (;;) {
			const { value, done } = merging.next();
			if (done) return { columns, order: value };
			await this.breathe();
		}
	}

	protected async *run(): AsyncGenerator<Chunk, void> {
		if (this.#keys.length === 0) yield* this.chunks(this.#input);
		else if (this.#known.length > 0) yield* this.#finish();
		else yield* this.#full();
	}

	async *#full(): AsyncGenerator<Chunk, void> {
		const limit = this.#limit;
		let sorted: Rows[] = [];
		let pending = 0;
		/** Rows that later ones have to come before: as many as the limit says. */
		let best: Rows | undefined;
		let filter: Rows | undefined;
		let count = 0;
		let bytes = 0;
		const union = unionBelow(this.#input);
		let streams: number[] | undefined = union && [];
		let runs: SortedRuns | undefined;
		const { externalFrom } = this.#settings;
		for await (const chunk of this.chunks(this.#input)) {
			if (chunk.rows === 0) continue;
			let rows = this.#take(chunk);
			if (!filter) {
				const kept = limit > 0 ? Math.min(limit, rows.rows) : rows.rows;
				this.#memory.add(kept, (byteSize(rows) * kept) / rows.rows);
			}
			if (limit > 0 && (filter ?? best)) {
				const { mask, count: kept } = this.#before((filter ?? best)!, rows);
				if (kept === 0) continue;
				if (filter && kept < rows.rows) rows = { ...rows, columns: rows.columns.map((column) => column.filter(mask, kept)), rows: kept };
			}
			rows = this.#sort(rows);
			if (limit >= FILTER_FROM && rows.rows >= limit && (!filter || this.#before(filter, last(rows, limit)).count > 0)) filter = rows;
			sorted.push(rows);
			streams?.push(union!.inputs.indexOf(union!.last!));
			pending += rows.rows;
			count += rows.rows;
			const size = byteSize(rows);
			bytes += size;
			if (filter) this.#memory.add(rows.rows, size);
			if (!checkSize(this.#settings.limits, count, bytes, "result", "TOO_MANY_ROWS_OR_BYTES")) break;
			if (limit > 0 && sorted.length > 1 && pending > Math.max(2 * limit, this.#keys.unordered ? EXACT_UP_TO : 4096)) {
				const { columns, order } = await this.#mergeOrder(sorted);
				const merged = { columns: columns.map((column) => column.gather(order)), rows: order.length };
				sorted = [merged];
				streams = undefined;
				pending = merged.rows;
				if (merged.rows === limit) best = merged;
			}
			if (externalFrom > 0 && this.#memory.bytes > externalFrom) {
				runs ??= this.#runs();
				if (!runs) continue;
				await runs.write(this.#merged(sorted), this.#memory.bytes);
				sorted = [];
				streams = undefined;
				pending = 0;
				this.#memory.reset();
			}
		}
		if (!runs) {
			yield* this.#merge(sorted, streams);
			return;
		}
		const rest: SortedRows[] = [];
		for await (const rows of this.#merged(sorted)) rest.push(rows);
		sorted = [];
		for await (const rows of runs.merge(rest, () => this.breathe())) yield this.#give(rows);
	}

	/** Files for sorted rows, if there is a place for them. */
	#runs(): SortedRuns | undefined {
		this.#data = this.pace?.temporaryData?.("Sort");
		const types = this.#varying.map((i) => this.header[i]!.type);
		return this.#data && new SortedRuns(this.#data, types, this.#keys, this.#settings.maxBlockSize, this.#limit);
	}

	/** Rows come in groups with equal known keys. Each time a group is complete, all rows so far are sorted and given. */
	async *#finish(): AsyncGenerator<Chunk, void> {
		let waiting: Rows[] = [];
		for await (const chunk of this.chunks(this.#input)) {
			if (chunk.rows === 0) continue;
			const rows = this.#sort(this.#take(chunk));
			const previous = waiting[waiting.length - 1];
			const end = previous ? this.#endOfGroup(previous, rows) : rows.rows;
			if (end === rows.rows) {
				waiting.push(rows);
				this.#memory.add(rows.rows, byteSize(rows));
				continue;
			}
			const cut = (start: number, stop: number): Rows => ({
				columns: rows.columns.map((column) => column.slice(start, stop)),
				rows: stop - start,
			});
			if (end > 0) waiting.push(cut(0, end));
			yield* this.#merge(waiting);
			waiting = [cut(end, rows.rows)];
			this.#memory.reset();
			this.#memory.add(waiting[0]!.rows, byteSize(waiting[0]!));
		}
		yield* this.#merge(waiting);
	}

	/** Where the rows end that have the known keys of the last row of `previous`. */
	#endOfGroup(previous: Rows, { columns, rows }: Rows): number {
		const keys = this.#known.of(columns);
		const values = keys.map(({ column }) => column);
		const bound = this.#known.of(previous.columns).map(({ column }) => column);
		let low = -1;
		let high = rows;
		while (high - low > 1) {
			const middle = (low + high) >> 1;
			if (compareAcross(bound, previous.rows - 1, values, middle, keys) >= 0) low = middle;
			else high = middle;
		}
		return high;
	}
}

/** Memory for the values, and what Proton leaves free around each array of them: limits that are a power of 2 depend on that. */
const byteSize = ({ columns }: Rows): number => columns.reduce((sum, column) => sum + column.byteSize() + 128, 0);

function last({ columns }: Rows, limit: number): Rows {
	return { columns: columns.map((column) => column.slice(limit - 1, limit)), rows: 1 };
}
