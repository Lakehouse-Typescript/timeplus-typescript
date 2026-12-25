/** Quantiles of values with weights: the sum of the weights of each value is kept in a table. */
import { type Column, type ColumnVector, vectorWidth } from "../columns/index.ts";
import { ByteReader, ByteWriter } from "../common/bytes.ts";
import { hash128to64 } from "../common/hash/index.ts";
import { type BytesHash, WordTable, wordAt } from "./hash-tables.ts";
import { type Levels, QuantileFunction, type QuantileOptions, singlesOf, unsignedWords } from "./quantile-base.ts";
import type { RowStep } from "./support.ts";
import { isFloatKind, type NumberValue, readNumber, zeroOf } from "./value-list.ts";
import { numberWords } from "./unique-hashes.ts";
import { Weights, WeightTable, wideCrc } from "./weight-tables.ts";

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

/** The hash of `decimal128`. */
const decimalHash: BytesHash = (bytes, start) =>
	hash128to64(wordAt(bytes, start + 8), wordAt(bytes, start + 12), wordAt(bytes, start), wordAt(bytes, start + 4));

/** `quantile_exact_weighted` */
export class WeightedFunction extends QuantileFunction<WeightTable> {
	readonly #width: number;
	readonly #hash: BytesHash;

	constructor(options: QuantileOptions) {
		super(options);
		this.#width = vectorWidth[this.kind];
		this.#hash = options.argumentTypes[0]!.id === "decimal128" ? decimalHash : wideCrc;
	}

	create(): WeightTable {
		return new WeightTable(this.#width, this.#width <= 8 ? "crc32" : this.#hash);
	}

	bind(args: readonly Column[]): RowStep<WeightTable> {
		const [column] = args as [Column];
		const amounts = unsignedWords(this.argumentTypes[1]!, args[1]!);
		const { data } = column as ColumnVector;
		if (this.#width > 8) {
			const width = this.#width;
			const bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
			return (state, row) =>
				state.weights.add(state.bytes!.number(bytes, row * width, (row + 1) * width), amounts[2 * row]!, amounts[2 * row + 1]!);
		}
		const keys = numberWords(column, false);
		if (!isFloatKind(this.kind)) {
			return (state, row) =>
				state.weights.add(state.words!.number(keys[2 * row]!, keys[2 * row + 1]!), amounts[2 * row]!, amounts[2 * row + 1]!);
		}
		return (state, row) => {
			const value = data[row] as number;
			if (Number.isNaN(value)) return;
			// -0 is the same key as 0
			const number = value === 0 ? state.words!.number(0, 0) : state.words!.number(keys[2 * row]!, keys[2 * row + 1]!);
			state.weights.add(number, amounts[2 * row]!, amounts[2 * row + 1]!);
		};
	}

	merge(state: WeightTable, other: WeightTable): void {
		state.addAll(other);
	}

	protected one(state: WeightTable, level: number): NumberValue {
		return state.size === 0 ? this.nothing : this.all(state, oneLevel(level))[0]!;
	}

	protected all(state: WeightTable, levels: Levels): NumberValue[] {
		const order = state.order();
		if (order.length === 0) return Array.from(levels.levels, () => zeroOf(this.kind));
		const output = new ByteWriter();
		state.writeKeys(output, false);
		const input = new ByteReader(output.view());
		const values = new Array<NumberValue>(order.length);
		for (const number of order) values[number] = readNumber(this.kind, input);
		return reachedKeys(state.weights, order, sortedBy(order, values), levels).map((number) => values[number]!);
	}

	serialize(state: WeightTable, output: ByteWriter): void {
		state.write(output);
	}

	deserialize(input: ByteReader): WeightTable {
		return this.create().read(input);
	}

	override clone(state: WeightTable): WeightTable {
		return state.clone();
	}
}

function sortedBy(numbers: Int32Array, values: readonly NumberValue[]): Int32Array {
	return numbers.slice().sort((a, b) => (values[a]! < values[b]! ? -1 : values[a]! > values[b]! ? 1 : 0));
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
			if (Number.isNaN(value)) return;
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
