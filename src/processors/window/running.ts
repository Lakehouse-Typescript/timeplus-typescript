import { sumInLanes } from "../../aggregates/numbers.ts";
import { CountFunction, FloatSumFunction, IntegerSumFunction } from "../../aggregates/sums.ts";
import { type Column, ColumnVector } from "../../columns/index.ts";
import type { Header } from "../../common/block.ts";
import type { IntegerType } from "../../types/index.ts";
import type { Chunk } from "../chunk.ts";
import type { WindowDescription, WindowFrame, WindowFunctionDescription } from "../descriptions.ts";
import { plainColumn } from "../plain-column.ts";
import { markChanges } from "./changes.ts";
import { WindowFunction } from "./functions.ts";

/** Where partitions start, and rows with another place in the order. */
interface Marks {
	readonly rows: number;
	readonly partitions: Uint8Array;
	/** Empty if no function needs them. */
	readonly peers: Uint8Array;
	/** Where the frame of an aggregate function ends before the row, so that the rows between two of them share a value. */
	readonly frames: Uint8Array;
}

/** Goes on with a function from block to block. Gives the values after each row, as words of 64 bits, low half first. */
type Runner = (columns: readonly Column[], marks: Marks) => Int32Array;

/** Below this number of rows floats are added one after the other. */
const LANES = 16;
const LIMIT = 2 ** 32;

const NONE = new Uint8Array(0);

/** The numbers of rows in their partitions. */
function numberRunner(): Runner {
	let last = 0;
	return (_, { rows, partitions }) => {
		const words = new Int32Array(2 * rows);
		for (let row = 0; row < rows; row++) {
			last = partitions[row] === 0 ? last + 1 : 1;
			words[2 * row] = last;
		}
		return words;
	};
}

function rankRunner(isDense: boolean): Runner {
	let rowNumber = 0;
	let rank = 0;
	let denseRank = 0;
	return (_, { rows, partitions, peers }) => {
		const words = new Int32Array(2 * rows);
		for (let row = 0; row < rows; row++) {
			rowNumber++;
			if (partitions[row] !== 0) rowNumber = rank = denseRank = 1;
			else if (peers[row] !== 0) {
				rank = rowNumber;
				denseRank++;
			}
			words[2 * row] = isDense ? denseRank : rank;
		}
		return words;
	};
}

/** Sums of integers modulo 2^64. */
function integerRunner(position: number): Runner {
	let last: readonly [number, number] = [0, 0];
	return (columns, { rows, partitions }) => {
		const { kind, cells, data } = columns[position] as ColumnVector;
		const isWide = data.BYTES_PER_ELEMENT === 8;
		const isSigned = kind.startsWith("i");
		const values = isWide ? (cells as Int32Array) : new Int32Array(data as Int32Array);
		const words = new Int32Array(2 * rows);
		let [low, high] = last;
		for (let row = 0; row < rows; row++) {
			if (partitions[row] !== 0) low = high = 0;
			const lower = values[isWide ? 2 * row : row]!;
			const upper = isWide ? values[2 * row + 1]! : isSigned ? lower >> 31 : 0;
			const sum = low + (lower >>> 0);
			low = sum >>> 0;
			high = (high + upper + (sum >= LIMIT ? 1 : 0)) | 0;
			words[2 * row] = low;
			words[2 * row + 1] = high;
		}
		last = [low, high];
		return words;
	};
}

/** Sums of floats. Rows that come into the frame at the same time are summed up first, which matters for the last digits. */
function floatRunner(position: number): Runner {
	let sum = 0;
	return (columns, { rows, partitions, frames }) => {
		const { data } = columns[position] as ColumnVector;
		const values = data instanceof Float64Array ? data : new Float64Array(data as Float32Array);
		const sums = new Float64Array(rows);
		for (let row = 0; row < rows; ) {
			if (partitions[row] !== 0) sum = 0;
			const start = row;
			let batch = 0;
			do batch += values[row++]!;
			while (row < rows && frames[row] === 0);
			sum = row - start < LANES ? sum + batch : sumInLanes(sum, values, start, row);
			sums[row - 1] = sum;
		}
		return new Int32Array(sums.buffer);
	};
}

/** Gives the rows before each mark the value of the last of them. */
function shareBackwards(words: Int32Array, frames: Uint8Array): void {
	for (let row = frames.length - 2; row >= 0; row--) {
		if (frames[row + 1] !== 0) continue;
		words[2 * row] = words[2 * row + 2]!;
		words[2 * row + 1] = words[2 * row + 3]!;
	}
}

function vectorOf(words: Int32Array, type: string): ColumnVector {
	if (type === "f64") return new ColumnVector(type, new Float64Array(words.buffer));
	return type === "i64"
		? new ColumnVector(type, new BigInt64Array(words.buffer))
		: new ColumnVector("u64", new BigUint64Array(words.buffer));
}

interface Call {
	readonly run: Runner;
	/** `u64`, `i64` or `f64`. */
	readonly kind: string;
	/** Needs to know which rows are equal. */
	readonly usesPeers: boolean;
	/** All rows of a frame that ends with the last of them have the same value. */
	readonly isShared: boolean;
}

/** Finds out how to go on with a function, if there is a way. */
function callOf({ function: called, arguments: names }: WindowFunctionDescription, header: Header, isFromStart: boolean): Call | undefined {
	if (called instanceof WindowFunction) {
		const { counts } = called;
		if (counts === "rowNumber") return { run: numberRunner(), kind: "u64", usesPeers: false, isShared: false };
		return counts && { run: rankRunner(counts === "denseRank"), kind: "u64", usesPeers: true, isShared: false };
	}
	if (!isFromStart) return undefined;
	if (called instanceof CountFunction)
		return called.countsNulls ? { run: numberRunner(), kind: "u64", usesPeers: false, isShared: true } : undefined;
	const { kind } = called.resultType as IntegerType;
	const position = header.findIndex(({ name }) => name === names[0]);
	const argument = (called.argumentTypes[0] as IntegerType | undefined)?.kind ?? "";
	if (position < 0 || !/^([ui](8|16|32|64)|f32|f64)$/.test(argument)) return undefined;
	if (called instanceof FloatSumFunction && kind === "f64") return { run: floatRunner(position), kind, usesPeers: true, isShared: true };
	const isInteger = called instanceof IntegerSumFunction && (kind === "u64" || kind === "i64");
	return isInteger ? { run: integerRunner(position), kind, usesPeers: false, isShared: true } : undefined;
}

/** A block whose last rows get their values only when the end of their frame is known. */
interface Waiting {
	readonly chunk: Chunk;
	readonly words: readonly Int32Array[];
	/** The first row without its last value. */
	readonly from: number;
}

/** Whether a frame starts with the partition and ends with the row, the rows equal to it, or the partition. */
function isFromStart({ type, begin, beginOffset, end, endOffset }: WindowFrame): boolean {
	return type !== "groups" && begin === "unbounded" && !beginOffset && !endOffset && (end === "current" || end === "unbounded");
}

/**
 * Computes window functions that only need the value of the row before, such as `row_number`, or sums from the start of the partition on.
 * It goes over whole blocks and not from frame to frame.
 */
export class RunningCalculation {
	readonly #calls: readonly Call[];
	readonly #isRows: boolean;
	/** Frames end with the partition. */
	readonly #isWhole: boolean;
	readonly #usesPeers: boolean;
	readonly #partitionBy: readonly number[];
	readonly #orderBy: readonly number[];
	#last: readonly Column[] | undefined;
	#waiting: Waiting[] = [];

	/** Nothing if there are other functions, or offsets that have to be checked. */
	static for(header: Header, { partitionBy, orderBy, frame, functions }: WindowDescription): RunningCalculation | undefined {
		if (frame.beginOffset || frame.endOffset) return undefined;
		const calls = functions.flatMap((call) => callOf(call, header, isFromStart(frame)) ?? []);
		const position = ({ name }: { readonly name: string }): number => header.findIndex((column) => column.name === name);
		const places = [partitionBy.map(position), orderBy.map(position)] as const;
		if (calls.length < functions.length || places.flat().includes(-1)) return undefined;
		return new RunningCalculation(calls, frame, ...places);
	}

	private constructor(calls: readonly Call[], { type, end }: WindowFrame, partitionBy: readonly number[], orderBy: readonly number[]) {
		this.#isRows = type === "rows";
		this.#isWhole = end === "unbounded";
		const sharesNothing = this.#isRows && !this.#isWhole;
		this.#calls = sharesNothing ? calls.map((call) => ({ ...call, isShared: false })) : calls;
		this.#usesPeers = this.#calls.some(({ usesPeers, isShared }) => usesPeers || (isShared && !this.#isWhole));
		this.#partitionBy = partitionBy;
		this.#orderBy = orderBy;
	}

	/** Bytes of the blocks that are held back. */
	get byteSize(): number {
		return this.#waiting.reduce((sum, { chunk }) => sum + chunk.byteSize, 0);
	}

	#marks(columns: readonly Column[], rows: number): Marks {
		const last = this.#last;
		const mark = (positions: readonly number[]): Uint8Array => {
			const pick = (from: readonly Column[]) => positions.map((position) => from[position]!);
			return positions.length === 0 ? new Uint8Array(rows) : markChanges(pick(columns), rows, last && pick(last));
		};
		const partitions = mark(this.#partitionBy);
		if (!last) partitions[0] = 1;
		if (!this.#usesPeers) return { rows, partitions, peers: NONE, frames: partitions };
		const peers = this.#isRows ? new Uint8Array(rows).fill(1) : mark(this.#orderBy);
		if (this.#isWhole) return { rows, partitions, peers, frames: partitions };
		const frames = peers.slice();
		for (let row = 0; row < rows; row++) frames[row]! |= partitions[row]!;
		return { rows, partitions, peers, frames };
	}

	/** Takes in a block that is not empty. Gives the blocks that are done now. */
	add(chunk: Chunk): Chunk[] {
		const columns = chunk.columns.map(plainColumn);
		const { rows } = chunk;
		const marks = this.#marks(columns, rows);
		this.#last = columns;
		const words = this.#calls.map(({ run, isShared }) => {
			const values = run(columns, marks);
			if (isShared) shareBackwards(values, marks.frames);
			return values;
		});
		const isHeld = this.#calls.some(({ isShared }) => isShared);
		if (!isHeld) return [this.#withResults({ chunk, words, from: rows })];
		const from = marks.frames.lastIndexOf(1);
		// If the block starts with rows of the last frame, this frame ends here or goes on behind the block.
		let done: Chunk[] = [];
		if (marks.frames[0] !== 0) done = this.finish();
		else if (from > 0) done = this.#close(words, 0);
		this.#waiting.push({ chunk, words, from: Math.max(from, 0) });
		return done;
	}

	/** There are no more rows, or none for the last frame. */
	finish(): Chunk[] {
		const last = this.#waiting.at(-1);
		return last ? this.#close(last.words, last.chunk.rows - 1) : [];
	}

	/** Gives the waiting rows the values of a row of one block. */
	#close(source: readonly Int32Array[], row: number): Chunk[] {
		const waiting = this.#waiting;
		this.#waiting = [];
		for (const { words, from } of waiting) {
			for (const [i, values] of words.entries()) {
				if (!this.#calls[i]!.isShared) continue;
				const [low, high] = [source[i]![2 * row]!, source[i]![2 * row + 1]!];
				for (let at = 2 * from; at < values.length; at += 2) {
					values[at] = low;
					values[at + 1] = high;
				}
			}
		}
		return waiting.map((block) => this.#withResults(block));
	}

	#withResults({ chunk, words }: Waiting): Chunk {
		return chunk.with([...chunk.columns, ...words.map((values, i) => vectorOf(values, this.#calls[i]!.kind))]);
	}
}
