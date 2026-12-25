import type { AggregateFunction, GroupedStates } from "../../aggregates/aggregate-function.ts";
import { createGroups } from "../../aggregates/aggregate-function.ts";
import { CountFunction, IntegerSumFunction } from "../../aggregates/sums.ts";
import type { Column, ColumnBuilder } from "../../columns/index.ts";
import type { Header } from "../../common/block.ts";
import { DbError } from "../../common/errors.ts";
import type { Chunk } from "../chunk.ts";
import type { WindowDescription, WindowFrame } from "../descriptions.ts";
import { plainColumn } from "../plain-column.ts";
import { markChanges } from "./changes.ts";
import { type WindowBlock, type WindowEvaluator, WindowFunction, type WindowView } from "./functions.ts";
import { type RangeKeys, RangeOffset, rangeKeys } from "./range-offset.ts";

/** Values of one function for the rows of a block. Rows with the same frame share a value. */
class Results {
	readonly #builder: ColumnBuilder;
	readonly #places: Uint32Array;
	#rows = 0;

	constructor(call: AggregateFunction, rows: number) {
		this.#builder = call.resultType.builder(16);
		this.#places = new Uint32Array(rows);
	}

	get isEmpty(): boolean {
		return this.#rows === 0;
	}

	/** To be called when the builder has got a value. */
	added(): void {
		this.#places[this.#rows++] = this.#builder.size - 1;
	}

	repeat(): void {
		this.#places[this.#rows] = this.#places[this.#rows - 1]!;
		this.#rows++;
	}

	get builder(): ColumnBuilder {
		return this.#builder;
	}

	finish(): Column {
		const isPlain = this.#builder.size === this.#rows;
		const column = this.#builder.finish();
		return isPlain ? column : column.gather(this.#places);
	}
}

interface Block extends WindowBlock {
	readonly chunk: Chunk;
	/** Behind the last row. */
	readonly end: number;
	/** 1 for rows that start a partition. */
	readonly partitions: Uint8Array | undefined;
	/** 1 for rows that have another place in the order than the row before. */
	readonly peers: Uint8Array | undefined;
	readonly keys: RangeKeys | undefined;
	readonly results: readonly Results[];
}

interface Call {
	readonly function: AggregateFunction;
	readonly args: readonly number[];
	readonly evaluate: WindowEvaluator | undefined;
	/** One group with the rows of the frame. */
	readonly states: GroupedStates | undefined;
	/** Rows can be taken out again, and that gives the very same result. */
	readonly isReversible: boolean;
}

/** From this number of rows on it pays to take rows out of a state and not to start again. */
const REVERSE_FROM = 16;
let minusOnes = new Int8Array(0);

/**
 * Computes window functions row by row. Rows are numbered from the start of the input, and blocks of rows are kept as long as a frame
 * can reach them.
 */
export class WindowCalculation implements WindowView {
	readonly #calls: readonly Call[];
	readonly #frame: WindowFrame;
	readonly #isRows: boolean;
	readonly #partitionBy: readonly number[];
	readonly #orderBy: readonly number[];
	readonly #direction: 1 | -1;
	readonly #begin: RangeOffset | undefined;
	readonly #end: RangeOffset | undefined;
	#blocks: Block[] = [];
	/** Behind the last row that {@link take} has given. */
	#given = 0;
	/** Block that was found last. */
	#found: Block | undefined;
	/** Rows so far. */
	#rows = 0;
	#isFinished = false;

	row = 0;
	rowNumber = 1;
	rank = 1;
	denseRank = 1;
	frameStart = 0;
	frameEnd = 0;
	#partitionStart = 0;
	#partitionEnd = 0;
	#partitionEnded = false;
	#peerStart = 0;
	/** The frame that the states of aggregate functions are for. */
	#lastStart = 0;
	#lastEnd = 0;
	/** The results that were written last are for the same frame. */
	#isSameFrame = false;

	constructor(header: Header, { partitionBy, orderBy, frame, functions }: WindowDescription) {
		const position = ({ name }: { readonly name: string }): number => {
			const found = header.findIndex((column) => column.name === name);
			if (found < 0) throw new DbError("NOT_FOUND_COLUMN_IN_BLOCK", `Not found column ${name} in block`);
			return found;
		};
		this.#calls = functions.map((call): Call => {
			const evaluate = call.function instanceof WindowFunction ? call.function.open() : undefined;
			const states = evaluate ? undefined : createGroups(call.function);
			states?.ensure(1);
			return {
				function: call.function,
				args: call.arguments.map((name) => position({ name })),
				evaluate,
				states,
				isReversible: call.function instanceof CountFunction || call.function instanceof IntegerSumFunction,
			};
		});
		this.#frame = frame;
		this.#isRows = frame.type === "rows";
		this.#partitionBy = partitionBy.map(position);
		this.#orderBy = orderBy.map(position);
		this.#direction = orderBy[0]?.direction ?? 1;
		const { beginOffset, endOffset } = frame;
		if (frame.type === "range" && (beginOffset || endOffset)) {
			const { type } = header[this.#orderBy[0]!]!;
			const ascending = this.#direction > 0;
			if (beginOffset) this.#begin = new RangeOffset(type, beginOffset, frame.beginPreceding === ascending);
			if (endOffset) this.#end = new RangeOffset(type, endOffset, frame.endPreceding === ascending);
		}
	}

	/** Takes rows in. They must not be empty. */
	add(chunk: Chunk): void {
		const columns = chunk.columns.map(plainColumn);
		const last = this.#blocks.at(-1);
		const pick = (positions: readonly number[], from: readonly Column[]): Column[] => positions.map((position) => from[position]!);
		const mark = (positions: readonly number[]): Uint8Array | undefined =>
			positions.length === 0 ? undefined : markChanges(pick(positions, columns), chunk.rows, last && pick(positions, last.columns));
		this.#blocks.push({
			chunk,
			start: this.#rows,
			end: this.#rows + chunk.rows,
			columns,
			partitions: mark(this.#partitionBy),
			peers: this.#isRows ? undefined : mark(this.#orderBy),
			keys: this.#begin || this.#end ? rangeKeys(columns[this.#orderBy[0]!]!) : undefined,
			results: this.#calls.map((call) => new Results(call.function, chunk.rows)),
		});
		this.#rows += chunk.rows;
	}

	/** Bytes of the rows that are still needed. */
	get byteSize(): number {
		return this.#blocks.reduce((sum, { chunk }) => sum + chunk.byteSize, 0);
	}

	/** There are no more rows. */
	finish(): void {
		this.#isFinished = true;
	}

	blockOf(row: number): Block {
		const found = this.#found;
		if (found && row >= found.start && row < found.end) return found;
		const blocks = this.#blocks;
		let low = 0;
		let high = blocks.length - 1;
		while (low < high) {
			const middle = (low + high + 1) >> 1;
			if (blocks[middle]!.start <= row) low = middle;
			else high = middle - 1;
		}
		this.#found = blocks[low]!;
		return this.#found;
	}

	/** The first row from `start` on, and before `end`, that is marked, or `end`. */
	#nextMark(which: "partitions" | "peers", start: number, end: number): number {
		for (let row = start; row < end; ) {
			const block = this.blockOf(row);
			const marks = block[which];
			const found = marks ? marks.indexOf(1, row - block.start) : -1;
			if (found >= 0) return Math.min(block.start + found, end);
			row = block.end;
		}
		return end;
	}

	#findPartitionEnd(): void {
		if (this.#partitionEnded) return;
		const from = Math.max(this.#partitionEnd, this.#partitionStart + 1);
		this.#partitionEnd = this.#nextMark("partitions", from, this.#rows);
		this.#partitionEnded = this.#partitionEnd < this.#rows || this.#isFinished;
	}

	/** Finds the first row of the frame. False if more rows have to come first. */
	#findFrameStart(): boolean {
		const { begin, beginOffset, beginPreceding } = this.#frame;
		if (begin === "unbounded") return true;
		if (begin === "current") {
			this.frameStart = this.#peerStart;
			return true;
		}
		const end = this.#partitionEnd;
		if (this.#isRows) {
			const row = this.row + (beginPreceding ? -Number(beginOffset!.value) : Number(beginOffset!.value));
			this.frameStart = Math.max(this.#partitionStart, Math.min(row, end));
			return row < end || this.#partitionEnded;
		}
		return this.#moveBound("frameStart", this.#begin!, 0);
	}

	/** Moves a bound to the first row that comes behind the row of the offset, or that is equal to it if `least` is 0. */
	#moveBound(which: "frameStart" | "frameEnd", offset: RangeOffset, least: 0 | 1): boolean {
		const current = this.blockOf(this.row);
		const reference = current.keys![this.row - current.start]!;
		const end = this.#partitionEnd;
		let row = this[which];
		while (row < end) {
			const block = this.blockOf(row);
			const stop = Math.min(block.end, end);
			const keys = block.keys!;
			for (; row < stop; row++) {
				if (offset.compare(keys[row - block.start]!, reference) * this.#direction >= least) {
					this[which] = row;
					return true;
				}
			}
		}
		this[which] = end;
		return this.#partitionEnded;
	}

	#findFrameEnd(): boolean {
		const { end: bound, endOffset, endPreceding } = this.#frame;
		const end = this.#partitionEnd;
		if (bound === "unbounded") {
			this.frameEnd = end;
			return this.#partitionEnded;
		}
		if (this.#isRows) {
			const offset = bound === "current" ? 0 : endPreceding ? -Number(endOffset!.value) : Number(endOffset!.value);
			const row = this.row + offset + 1;
			this.frameEnd = Math.max(this.#partitionStart, Math.min(row, end));
			return row <= end || this.#partitionEnded;
		}
		if (bound === "current") {
			this.frameEnd = this.#nextMark("peers", Math.max(this.frameEnd, this.row + 1), end);
			return this.frameEnd < end || this.#partitionEnded;
		}
		return this.#moveBound("frameEnd", this.#end!, 1);
	}

	/** Passes rows on to an aggregate function, block by block. */
	#feed({ states, args }: Call, start: number, end: number, delta?: Int8Array): void {
		for (let row = start; row < end; ) {
			const block = this.blockOf(row);
			const stop = Math.min(block.end, end);
			const columns = args.map((position) => block.columns[position]!);
			states!.addToOne(0, columns, row - block.start, stop - block.start, delta);
			row = stop;
		}
	}

	/** Brings the aggregate functions to the new frame. Tells how many rows it had to look at. */
	#updateStates(): number {
		const { frameStart: start, frameEnd: end } = this;
		const [lastStart, lastEnd] = [this.#lastStart, this.#lastEnd];
		if (start === lastStart && end === lastEnd) return 0;
		this.#isSameFrame = false;
		let work = 0;
		for (const call of this.#calls) {
			if (!call.states) continue;
			if (start === lastStart) {
				this.#feed(call, lastEnd, end);
				work += end - lastEnd;
			} else if (call.isReversible && start < lastEnd && lastEnd - start >= Math.max(REVERSE_FROM, start - lastStart)) {
				const longest = this.#blocks.reduce((most, { chunk }) => Math.max(most, chunk.rows), 0);
				if (minusOnes.length < longest) minusOnes = new Int8Array(longest).fill(-1);
				this.#feed(call, lastStart, start, minusOnes);
				this.#feed(call, lastEnd, end);
				work += start - lastStart + end - lastEnd;
			} else {
				call.states.reset(0);
				this.#feed(call, start, end);
				work += end - start;
			}
		}
		this.#lastStart = start;
		this.#lastEnd = end;
		return work;
	}

	#writeRow(): void {
		const block = this.blockOf(this.row);
		for (let i = 0; i < this.#calls.length; i++) {
			const call = this.#calls[i]!;
			const results = block.results[i]!;
			if (call.evaluate) call.evaluate(this, call.args, results.builder);
			else if (this.#isSameFrame && !results.isEmpty) {
				results.repeat();
				continue;
			} else call.function.result(call.states!.get(0), results.builder);
			results.added();
		}
		this.#isSameFrame = true;
	}

	#startPartition(): void {
		const start = this.#partitionEnd;
		this.#partitionStart = start;
		this.#partitionEnded = false;
		this.frameStart = start;
		this.frameEnd = start;
		this.#lastStart = start;
		this.#lastEnd = start;
		this.#isSameFrame = false;
		this.#peerStart = start;
		this.rowNumber = 1;
		this.rank = 1;
		this.denseRank = 1;
		for (const { states } of this.#calls) states?.reset(0);
	}

	/** Goes on until rows are missing or about `budget` rows have been looked at. Then it gives false, as there is more to do. */
	work(budget: number): boolean {
		if (this.#rows === 0) return true;
		let left = budget;
		for (;;) {
			this.#findPartitionEnd();
			while (this.row < this.#partitionEnd) {
				if (left <= 0) return false;
				if (this.row !== this.#peerStart && this.#startsPeers(this.row)) {
					this.#peerStart = this.row;
					this.rank = this.rowNumber;
					this.denseRank++;
				}
				if (!this.#findFrameStart()) return true;
				if (this.frameEnd < this.frameStart) this.frameEnd = this.frameStart;
				if (!this.#findFrameEnd()) return true;
				left -= this.#updateStates() + 1;
				this.#writeRow();
				this.row++;
				this.rowNumber++;
			}
			if (!this.#partitionEnded || this.#partitionEnd === this.#rows) return true;
			this.#startPartition();
		}
	}

	#startsPeers(row: number): boolean {
		if (this.#isRows) return true;
		const { peers, start } = this.blockOf(row);
		return peers !== undefined && peers[row - start] !== 0;
	}

	/** Chunks whose rows are all done. Blocks that no frame can reach any more are dropped. */
	*take(): Generator<Chunk, void> {
		const blocks = this.#blocks;
		let drop = 0;
		for (const { chunk, end, results } of blocks) {
			if (end > this.row) break;
			if (end <= this.#given) continue;
			this.#given = end;
			yield chunk.with([...chunk.columns, ...results.map((result) => result.finish())]);
		}
		const first = Math.min(this.row, this.#lastStart);
		while (drop < blocks.length - 1 && blocks[drop]!.end <= first) drop++;
		if (drop > 0) this.#blocks = blocks.slice(drop);
	}
}
