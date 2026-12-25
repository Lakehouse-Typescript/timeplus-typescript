/** Quantiles of values with weights: the sum of the weights of each value is kept in a table. */
import { type Column, type ColumnVector, vectorWidth } from "../columns/index.ts";
import { ByteReader, ByteWriter } from "../common/bytes.ts";
import { crc32cWords, hash128to64 } from "../common/hash/index.ts";
import { type BytesHash, BytesTable, WordTable, writeWords } from "./hash-tables.ts";
import { type Levels, QuantileFunction, type QuantileOptions, singlesOf, unsignedWords } from "./quantile-base.ts";
import { grown, type RowStep } from "./support.ts";
import { isFloatKind, type NumberValue, readNumber, zeroOf } from "./value-list.ts";
import { numberWords } from "./unique-hashes.ts";

/** Sums with 64 bits that wrap around, one for each number of a key. */
export class Weights {
	#words: Uint32Array;

	constructor(length = 4) {
		this.#words = new Uint32Array(2 * length);
	}

	add(number: number, low: number, top: number): void {
		if (2 * number + 1 >= this.#words.length) this.#words = grown(this.#words, 2 * number + 2);
		const words = this.#words;
		const sum = words[2 * number]! + (low >>> 0);
		words[2 * number] = sum;
		words[2 * number + 1]! += (top >>> 0) + (sum >= 4294967296 ? 1 : 0);
	}

	set(number: number, low: number, top: number): void {
		this.add(number, 0, 0);
		this.#words[2 * number] = low;
		this.#words[2 * number + 1] = top;
	}

	get(number: number): number {
		return this.#words[2 * number + 1]! * 4294967296 + this.#words[2 * number]!;
	}

	/** Twice the sum, which also wraps around. */
	doubled(number: number): number {
		const low = this.#words[2 * number]!;
		return ((this.#words[2 * number + 1]! * 2 + (low >>> 31)) >>> 0) * 4294967296 + ((low << 1) >>> 0);
	}

	isZero(number: number): boolean {
		return (this.#words[2 * number + 1]! | this.#words[2 * number]!) === 0;
	}

	addFrom(number: number, other: Weights, from: number): void {
		this.add(number, other.#words[2 * from]!, other.#words[2 * from + 1]!);
	}

	write(number: number, output: ByteWriter): void {
		output.u32(this.#words[2 * number]!);
		output.u32(this.#words[2 * number + 1]!);
	}

	clone(): Weights {
		const copy = new Weights(0);
		copy.#words = this.#words.slice();
		return copy;
	}
}

/**
 * For each level, the number of the first key up to which the sum of the weights reaches it.
 * `tableOrder` has the numbers of the keys as they lie in the table and `sorted` as their values are sorted.
 */
function reachedKeys(weights: Weights, tableOrder: Int32Array, sorted: Int32Array, { levels, order }: Levels): number[] {
	let sum = 0;
	for (const number of tableOrder) sum += weights.get(number);
	const found = new Array<number>(levels.length).fill(sorted[sorted.length - 1]!);
	let at = 0;
	let reached = 0;
	for (const number of sorted) {
		reached += weights.get(number);
		while (reached >= Math.ceil(sum * levels[order[at]!]!)) {
			found[order[at]!] = number;
			if (++at === order.length) return found;
		}
	}
	return found;
}

const oneLevel = (level: number): Levels => ({ levels: Float64Array.of(level), order: [0] });

const wordAt = (bytes: Uint8Array, at: number): number =>
	bytes[at]! | (bytes[at + 1]! << 8) | (bytes[at + 2]! << 16) | (bytes[at + 3]! << 24);

/** The hash of `decimal128`. */
const decimalHash: BytesHash = (bytes, start) =>
	hash128to64(wordAt(bytes, start + 8), wordAt(bytes, start + 12), wordAt(bytes, start), wordAt(bytes, start + 4));

/** `HashCRC32` of integers with 128 and 256 bits. */
const wideCrc: BytesHash = (bytes, start, end) => {
	let hash = -1;
	for (let at = start; at < end; at += 8) hash = crc32cWords(hash, wordAt(bytes, at), wordAt(bytes, at + 4));
	return hash;
};

/** The table of the keys: words for up to 64 bits, else bytes. */
type KeyTable = { readonly words: WordTable; readonly bytes?: undefined } | { readonly bytes: BytesTable; readonly words?: undefined };

type WeightedState = KeyTable & { readonly weights: Weights };

/** `quantile_exact_weighted` */
export class WeightedFunction extends QuantileFunction<WeightedState> {
	readonly #width: number;
	readonly #hash: BytesHash;

	constructor(options: QuantileOptions) {
		super(options);
		this.#width = vectorWidth[this.kind];
		this.#hash = options.argumentTypes[0]!.id === "decimal128" ? decimalHash : wideCrc;
	}

	create(): WeightedState {
		const weights = new Weights();
		return this.#width <= 8
			? { words: new WordTable(4, "crc32", true), weights }
			: { bytes: new BytesTable(4, this.#hash, this.#width), weights };
	}

	bind(args: readonly Column[]): RowStep<WeightedState> {
		const [column] = args as [Column];
		const amounts = unsignedWords(this.argumentTypes[1]!, args[1]!);
		const { data } = column as ColumnVector;
		if (this.#width > 8) {
			const width = this.#width;
			const bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
			return (state, row) => {
				const number = state.bytes!.number(bytes, row * width, (row + 1) * width);
				state.weights.add(number, amounts[2 * row]!, amounts[2 * row + 1]!);
			};
		}
		const keys = numberWords(column, false);
		if (!isFloatKind(this.kind)) {
			return (state, row) =>
				state.weights.add(state.words!.number(keys[2 * row]!, keys[2 * row + 1]!), amounts[2 * row]!, amounts[2 * row + 1]!);
		}
		return (state, row) => {
			const value = data[row] as number;
			if (value !== value) return;
			// -0 is the same key as 0
			const number = value === 0 ? state.words!.number(0, 0) : state.words!.number(keys[2 * row]!, keys[2 * row + 1]!);
			state.weights.add(number, amounts[2 * row]!, amounts[2 * row + 1]!);
		};
	}

	merge(state: WeightedState, other: WeightedState): void {
		if (other.bytes) {
			for (const from of other.bytes.order()) state.weights.addFrom(state.bytes!.number(other.bytes.key(from)), other.weights, from);
		} else {
			other.words.each((low, top, from) => state.weights.addFrom(state.words!.number(low, top), other.weights, from));
		}
	}

	/** The numbers of the keys in the order of the table. */
	#order({ words, bytes }: WeightedState): Int32Array {
		if (bytes) return bytes.order();
		const order = new Int32Array(words.size);
		let at = 0;
		words.each((_low, _top, number) => {
			order[at++] = number;
		});
		return order;
	}

	/** Writes the keys in the order of the table, each with its weight if there are some. */
	#writeKeys({ words, bytes }: WeightedState, output: ByteWriter, weights?: Weights): void {
		if (bytes) {
			for (const number of bytes.order()) {
				output.append(bytes.key(number));
				weights?.write(number, output);
			}
			return;
		}
		words.each((low, top, number) => {
			writeWords(output, low, top, this.#width);
			weights?.write(number, output);
		});
	}

	protected one(state: WeightedState, level: number): NumberValue {
		return (state.words ?? state.bytes).size === 0 ? this.nothing : this.all(state, oneLevel(level))[0]!;
	}

	protected all(state: WeightedState, levels: Levels): NumberValue[] {
		const order = this.#order(state);
		if (order.length === 0) return Array.from(levels.levels, () => zeroOf(this.kind));
		const output = new ByteWriter();
		this.#writeKeys(state, output);
		const input = new ByteReader(output.view());
		const values = new Array<NumberValue>(order.length);
		for (const number of order) values[number] = readNumber(this.kind, input);
		return reachedKeys(state.weights, order, sortedBy(order, values), levels).map((number) => values[number]!);
	}

	serialize(state: WeightedState, output: ByteWriter): void {
		output.varUInt((state.words ?? state.bytes).size);
		this.#writeKeys(state, output, state.weights);
	}

	deserialize(input: ByteReader): WeightedState {
		const state = this.create();
		const width = this.#width;
		const size = input.varUInt();
		for (let i = 0; i < size; i++) {
			const number = state.bytes ? state.bytes.number(input.take(width)) : readKey(state.words, input, width);
			state.weights.set(number, input.u32(), input.u32());
		}
		return state;
	}

	override clone({ words, bytes, weights }: WeightedState): WeightedState {
		return words ? { words: words.clone(), weights: weights.clone() } : { bytes: bytes.clone(), weights: weights.clone() };
	}
}

function sortedBy(numbers: Int32Array, values: readonly NumberValue[]): Int32Array {
	return numbers.slice().sort((a, b) => (values[a]! < values[b]! ? -1 : values[a]! > values[b]! ? 1 : 0));
}

function readKey(table: WordTable, input: ByteReader, width: number): number {
	const low = width === 1 ? input.u8() : width === 2 ? input.u16() : input.i32();
	return table.number(low, width === 8 ? input.i32() : 0);
}

interface BrainFloatState {
	readonly table: WordTable;
	readonly weights: Weights;
}

const keyBits = new Uint32Array(1);
const keyFloat = new Float32Array(keyBits.buffer);

/** The float that a key stands for. */
function floatOf(key: number): number {
	keyBits[0] = key << 16;
	return keyFloat[0]!;
}

/** `quantile_b_float16` and `quantile_b_float16_weighted`: only the upper 16 bits of floats are kept. */
export class BrainFloatFunction extends QuantileFunction<BrainFloatState> {
	readonly #isWeighted: boolean;

	constructor(options: QuantileOptions) {
		super(options);
		this.#isWeighted = options.name.endsWith("weighted");
	}

	create(): BrainFloatState {
		return { table: new WordTable(4, "self", true), weights: new Weights() };
	}

	bind(args: readonly Column[]): RowStep<BrainFloatState> {
		const singles = singlesOf(args[0]!);
		const bits = new Uint32Array(singles.buffer, singles.byteOffset, singles.length);
		const amounts = this.#isWeighted ? unsignedWords(this.argumentTypes[1]!, args[1]!) : undefined;
		return ({ table, weights }, row) => {
			const value = singles[row]!;
			if (value !== value) return;
			const number = table.number(bits[row]! >>> 16, 0);
			if (amounts) weights.add(number, amounts[2 * row]!, amounts[2 * row + 1]!);
			else weights.add(number, 1, 0);
		};
	}

	merge(state: BrainFloatState, other: BrainFloatState): void {
		other.table.each((key, _, from) => state.weights.addFrom(state.table.number(key, 0), other.weights, from));
	}

	protected one(state: BrainFloatState, level: number): NumberValue {
		return this.all(state, oneLevel(level))[0]!;
	}

	protected all({ table, weights }: BrainFloatState, levels: Levels): NumberValue[] {
		if (table.size === 0) return Array.from(levels.levels, () => this.nothing);
		const order = new Int32Array(table.size);
		const values = new Array<number>(table.size);
		let at = 0;
		table.each((key, _, number) => {
			order[at++] = number;
			values[number] = floatOf(key);
		});
		return reachedKeys(weights, order, sortedBy(order, values), levels).map((number) => this.fromFloat(values[number]!));
	}

	serialize({ table, weights }: BrainFloatState, output: ByteWriter): void {
		output.varUInt(table.size);
		table.each((key, _, number) => {
			output.u16(key);
			weights.write(number, output);
		});
	}

	deserialize(input: ByteReader): BrainFloatState {
		const state = this.create();
		const size = input.varUInt();
		state.table.reserve(size);
		for (let i = 0; i < size; i++) state.weights.set(state.table.number(input.u16(), 0), input.u32(), input.u32());
		return state;
	}

	override clone({ table, weights }: BrainFloatState): BrainFloatState {
		return { table: table.clone(), weights: weights.clone() };
	}
}
