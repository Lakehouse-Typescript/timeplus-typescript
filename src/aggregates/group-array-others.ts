/** Functions that make an array of the values of a group in other ways than `group_array`, and `group_concat`. */
import type { ArrayBuilder, Column, ColumnBuilder, Value } from "../columns/index.ts";
import { VariantValue } from "../columns/index.ts";
import { type ByteReader, ByteWriter } from "../common/bytes.ts";
import { DbError, fail } from "../common/errors.ts";
import { convertValue } from "../interpreter/convert-value.ts";
import { Settings } from "../common/settings.ts";
import { formatSettingsFrom } from "../serialization/format-settings.ts";
import { getSerialization } from "../serialization/index.ts";
import {
	ArrayType,
	type DataType,
	DecimalType,
	getLeastSupertype,
	isDecimal,
	isInteger,
	NullableType,
	parseType,
	types,
} from "../types/index.ts";
import { isNumberLike, limitParameter, optionalLimit } from "./group-array.ts";
import { pushHeap, sortList, trySortList } from "./libcxx.ts";
import { decimalScale, floatReader, numericWidth } from "./numbers.ts";
import {
	BoundAggregate,
	type Call,
	defineAggregate,
	illegalType,
	isIntegerParameter,
	oneArgument,
	parameterText,
	plainParameter,
	type RowStep,
	twoArguments,
	unsignedParameter,
	wrongCount,
} from "./support.ts";
import { type ValueCodec, valueCodec } from "./value-codec.ts";

const LARGEST = 0xffffff;

/** The smallest type for a parameter. */
export function parameterType(value: Value): DataType {
	if (value instanceof VariantValue) return parseType(value.type);
	if (value === null) return new NullableType(types.nothing);
	if (typeof value === "string") return types.string;
	if (typeof value === "boolean") return types.bool;
	if (Array.isArray(value)) return new ArrayType(getLeastSupertype(value.map((element) => parameterType(element as Value))));
	if (typeof value === "number" && !Number.isInteger(value)) return types.float64;
	return (value as number) < 0 ? types.int64 : types.uint64;
}

/** A parameter as a value of its {@link parameterType}. */
export function parameterValue(value: Value): Value {
	if (Array.isArray(value)) return value.map((element) => parameterValue(element as Value));
	return isIntegerParameter(value) ? BigInt(value) : plainParameter(value);
}

class InsertAtFunction extends BoundAggregate<Value[]> {
	readonly resultType: ArrayType;
	readonly #codec: ValueCodec;
	readonly #default: Value;
	/** The length of all arrays, or 0. */
	readonly #length: number;

	constructor({ name, types: argumentTypes, parameters }: Call) {
		super(name, argumentTypes, parameters);
		const type = argumentTypes[0]!;
		this.resultType = new ArrayType(type);
		this.#codec = valueCodec(type);
		if (parameters.length > 2) wrongCount(`Aggregate function ${name} requires at most two parameters.`);
		this.#length = parameters.length === 2 ? unsignedParameter(parameters[1]) : 0;
		if (this.#length > LARGEST) throw new DbError("TOO_LARGE_ARRAY_SIZE", "Too large array size");
		const position = argumentTypes[1]!;
		if (!isInteger(position) || position.signed) illegalType(`Second argument of aggregate function ${name} must be unsigned integer.`);
		const value = parameters[0] ?? null;
		if (value === null) {
			this.#default = type.defaultValue();
			return;
		}
		const converted = convertValue(parameterValue(value), parameterType(value), type);
		if (converted === null)
			throw new DbError(
				"CANNOT_CONVERT_TYPE",
				`Cannot convert parameter of aggregate function ${name} (${parameterText(value)}) to type ${type.name} to be used as default value in array`,
			);
		this.#default = converted;
	}

	create(): Value[] {
		return [];
	}

	bind(args: readonly Column[]): RowStep<Value[]> {
		const [column, positions] = args as [Column, Column];
		return (state, row) => {
			const position = Number(BigInt.asUintN(64, BigInt(positions.get(row) as number | bigint)));
			if (this.#length > 0 && position >= this.#length) return;
			if (position >= LARGEST) {
				const text = `position argument (${positions.get(row)}) is greater or equals to limit (${LARGEST})`;
				throw new DbError("TOO_LARGE_ARRAY_SIZE", `Too large array size: ${text}`);
			}
			while (state.length <= position) state.push(null);
			state[position] ??= column.get(row);
		};
	}

	merge(state: Value[], other: Value[]): void {
		for (let i = 0; i < other.length; i++) {
			if (i === state.length) state.push(other[i]!);
			else state[i] ??= other[i]!;
		}
	}

	result(state: Value[], output: ColumnBuilder): void {
		const { data } = output as ArrayBuilder;
		const length = Math.max(this.#length, state.length);
		for (let i = 0; i < length; i++) data.append(state[i] ?? this.#default);
		(output as ArrayBuilder).commit();
	}

	serialize(state: Value[], output: ByteWriter): void {
		output.varUInt(state.length);
		for (const value of state) {
			output.u8(value === null ? 1 : 0);
			if (value !== null) this.#codec.write(value, output);
		}
	}

	deserialize(input: ByteReader): Value[] {
		const size = input.varUInt();
		if (size > LARGEST) throw new DbError("TOO_LARGE_ARRAY_SIZE", "Too large array size");
		return Array.from({ length: size }, () => (input.u8() === 0 ? this.#codec.read(input) : null));
	}

	override clone(state: Value[]): Value[] {
		return state.slice();
	}
}

/** Sums of all rows so far, and what they are added with. */
interface Accumulator {
	readonly type: DataType;
	reader(column: Column): (row: number) => Value;
	add(a: Value, b: Value): Value;
	subtract(a: Value, b: Value): Value;
	divide(a: Value, count: number): Value;
}

const floats: Omit<Accumulator, "reader"> = {
	type: types.float64,
	add: (a, b) => (a as number) + (b as number),
	subtract: (a, b) => (a as number) - (b as number),
	divide: (a, count) => (a as number) / count,
};

function integers(type: DataType, bits: number, signed: boolean): Accumulator {
	const wrap = signed ? BigInt.asIntN : BigInt.asUintN;
	return {
		type,
		reader: (column) => (row) => wrap(bits, BigInt(column.get(row) as number | bigint)),
		add: (a, b) => wrap(bits, (a as bigint) + (b as bigint)),
		subtract: (a, b) => wrap(bits, (a as bigint) - (b as bigint)),
		divide: (a, count) => (Number.isFinite(count) ? (a as bigint) / wrap(bits, BigInt(count)) : 0n),
	};
}

function accumulator(type: DataType, isAverage: boolean): Accumulator | undefined {
	if (isDecimal(type)) return integers(new DecimalType(38, decimalScale(type)), 128, true);
	const width = numericWidth(type);
	if (width === 0) return undefined;
	if (isAverage || type.id.startsWith("float")) return { ...floats, reader: (column) => floatReader(type, column) };
	const signed = isInteger(type) ? type.signed : type.id.startsWith("enum");
	const bits = Math.max(64, width * 8);
	return integers(types[`${signed ? "" : "u"}int${bits}` as "int64"], bits, signed);
}

interface MovingState {
	/** The sum up to each row. */
	sums: Value[];
	sum: Value;
}

class MovingFunction extends BoundAggregate<MovingState> {
	readonly resultType: ArrayType;
	readonly #numbers: Accumulator;
	readonly #codec: ValueCodec;
	readonly #window: number;
	readonly #isAverage: boolean;

	constructor(name: string, type: DataType, window: number, isAverage: boolean) {
		super(name, [type]);
		const numbers = accumulator(type, isAverage) ?? illegalType(`Illegal type ${type.name} of argument for aggregate function ${name}`);
		this.#numbers = numbers;
		this.#codec = valueCodec(numbers.type);
		this.resultType = new ArrayType(numbers.type);
		this.#window = window;
		this.#isAverage = isAverage;
	}

	create(): MovingState {
		return { sums: [], sum: this.#numbers.type.defaultValue() };
	}

	bind(args: readonly Column[]): RowStep<MovingState> {
		const { add } = this.#numbers;
		const read = this.#numbers.reader(args[0]!);
		return (state, row) => {
			state.sum = add(state.sum, read(row));
			state.sums.push(state.sum);
		};
	}

	merge(state: MovingState, other: MovingState): void {
		const { add } = this.#numbers;
		for (const sum of other.sums) state.sums.push(add(sum, state.sum));
		state.sum = add(state.sum, other.sum);
	}

	result({ sums }: MovingState, output: ColumnBuilder): void {
		const { subtract, divide } = this.#numbers;
		const window = Number.isFinite(this.#window) ? this.#window : sums.length;
		const values = sums.map((sum, i) => {
			const part = i < window ? sum : subtract(sum, sums[i - window]!);
			return this.#isAverage ? divide(part, window) : part;
		});
		output.append(values);
	}

	serialize({ sums }: MovingState, output: ByteWriter): void {
		output.varUInt(sums.length);
		for (const sum of sums) this.#codec.write(sum, output);
	}

	deserialize(input: ByteReader): MovingState {
		const size = input.varUInt();
		if (size > LARGEST) throw new DbError("TOO_LARGE_ARRAY_SIZE", "Too large array size");
		const state = this.create();
		for (let i = 0; i < size; i++) state.sums.push(this.#codec.read(input));
		if (size > 0) state.sum = state.sums[size - 1]!;
		return state;
	}

	override clone({ sums, sum }: MovingState): MovingState {
		return { sums: sums.slice(), sum };
	}
}

/** With more elements than this, Proton keeps them without order. */
const HEAP_LIMIT = 1_000_000;

/** The order of numbers by their bits, which Proton uses for longer lists: -0 before 0, and nan at the end. */
function byBits(a: Value, b: Value): number {
	if (a! < b!) return -1;
	if (a! > b!) return 1;
	const noNumbers = Number(Number.isNaN(a)) - Number(Number.isNaN(b));
	return noNumbers || Number(Object.is(b, -0)) - Number(Object.is(a, -0));
}

/** Proton takes the bits of addresses for those of floats: the upper half comes first, and in the opposite order. */
function byAddressBits(a: Value, b: Value): number {
	const key = (value: Value): number => ((value as number) >= 2 ** 31 ? -(value as number) : (value as number));
	return key(a) - key(b);
}

class SortedArrayFunction extends BoundAggregate<Value[]> {
	readonly resultType: ArrayType;
	readonly #limit: number;
	readonly #codec: ValueCodec;
	readonly #isPlain: boolean;
	readonly #less: (a: Value, b: Value) => boolean;

	constructor(type: DataType, parameters: readonly Value[], limit: number) {
		super("group_array_sorted", [type], parameters);
		if (limit > LARGEST)
			fail("BAD_ARGUMENTS", `Too large limit parameter for groupArraySorted aggregate function, it should not exceed ${LARGEST}`);
		this.resultType = new ArrayType(type);
		this.#limit = limit;
		this.#codec = valueCodec(type);
		this.#isPlain = isNumberLike(type) || type.id === "ipv4";
		const { compare } = this.#codec;
		// nan comes first among numbers
		if (type.id.startsWith("float")) this.#less = (a, b) => a! < b! || (Number.isNaN(a) && !Number.isNaN(b));
		else this.#less = (a, b) => compare(a, b) < 0;
	}

	create(): Value[] {
		return [];
	}

	#add(state: Value[], value: Value): void {
		const less = this.#less;
		if (this.#limit > HEAP_LIMIT) {
			state.push(value);
			if (state.length >= 2 * this.#limit) this.#sort(state);
		} else if (state.length < this.#limit) {
			state.push(value);
			pushHeap(state, less);
		} else if (less(value, state[0]!)) {
			state[0] = value;
			this.#sink(state);
		}
	}

	/** Brings a new first element to its place in the heap. */
	#sink(state: Value[]): void {
		const less = this.#less;
		const size = state.length;
		if (size < 2) return;
		let child = size > 2 && less(state[1]!, state[2]!) ? 2 : 1;
		const value = state[0]!;
		if (less(state[child]!, value)) return;
		let place = 0;
		do {
			state[place] = state[child]!;
			place = child;
			child = 2 * child + 1;
			if (child >= size) break;
			if (child + 1 < size && less(state[child]!, state[child + 1]!)) child++;
		} while (!less(state[child]!, value));
		state[place] = value;
	}

	#sort(state: Value[]): void {
		if (!this.#isPlain) sortList(state, this.#less);
		else if (!trySortList(state, this.#less)) state.sort(this.argumentTypes[0]!.id === "ipv4" ? byAddressBits : byBits);
		if (state.length > this.#limit) state.length = this.#limit;
	}

	bind(args: readonly Column[]): RowStep<Value[]> {
		const [column] = args as [Column];
		return (state, row) => this.#add(state, column.get(row));
	}

	merge(state: Value[], other: Value[]): void {
		for (const value of other) this.#add(state, value);
	}

	/** The state is sorted by this and is no heap any more, so that rows after it are treated in another way, as in Proton. */
	result(state: Value[], output: ColumnBuilder): void {
		this.#sort(state);
		output.append(state);
	}

	serialize(state: Value[], output: ByteWriter): void {
		output.varUInt(state.length);
		for (const value of state) {
			if (!this.#isPlain) output.u8(1);
			this.#codec.write(value, output);
		}
	}

	deserialize(input: ByteReader): Value[] {
		const size = input.varUInt();
		if (size > this.#limit) throw new DbError("TOO_LARGE_ARRAY_SIZE", `Too large array size, it should not exceed ${this.#limit}`);
		return Array.from({ length: size }, () => (this.#isPlain || input.u8() !== 0 ? this.#codec.read(input) : null));
	}

	override clone(state: Value[]): Value[] {
		return state.slice();
	}
}

interface ConcatState {
	text: string;
	/** With a limit: where the text of each row starts and ends. */
	places: number[];
}

class ConcatFunction extends BoundAggregate<ConcatState> {
	readonly resultType = types.string;
	readonly #limit: number;
	readonly #delimiter: string;

	constructor(type: DataType, parameters: readonly Value[], delimiter: string, limit: number) {
		super("group_concat", [type], parameters);
		this.#delimiter = delimiter;
		this.#limit = limit;
	}

	create(): ConcatState {
		return { text: "", places: [] };
	}

	#add(state: ConcatState, text: string): void {
		if (state.text !== "") state.text += this.#delimiter;
		if (Number.isFinite(this.#limit)) state.places.push(state.text.length, state.text.length + text.length);
		state.text += text;
	}

	bind(args: readonly Column[]): RowStep<ConcatState> {
		const [column] = args as [Column];
		const type = this.argumentTypes[0]!;
		const read = textReader(type, column);
		return (state, row) => {
			if (state.places.length < 2 * this.#limit) this.#add(state, read(row));
		};
	}

	merge(state: ConcatState, { text, places }: ConcatState): void {
		if (text === "") return;
		if (!Number.isFinite(this.#limit)) {
			this.#add(state, text);
			return;
		}
		const count = Math.min(places.length, 2 * this.#limit - state.places.length);
		for (let i = 0; i < count; i += 2) this.#add(state, text.slice(places[i]!, places[i + 1]!));
	}

	result(state: ConcatState, output: ColumnBuilder): void {
		output.append(state.text);
	}

	serialize({ text, places }: ConcatState, output: ByteWriter): void {
		output.string(text);
		if (!Number.isFinite(this.#limit)) return;
		output.varUInt(places.length / 2);
		for (const place of places) output.varUInt(place);
	}

	deserialize(input: ByteReader): ConcatState {
		const text = input.string();
		const places: number[] = [];
		if (Number.isFinite(this.#limit)) {
			const wrong = (message: string) => fail("BAD_ARGUMENTS", `Invalid ${message}`);
			const rows = input.varUInt64();
			if (rows >= 1n << 63n) wrong(`groupConcat state: num_rows (${rows}) is too large and would overflow the offsets array.`);
			const count = 2 * Number(rows);
			for (let i = 0; i < count; i++) {
				const place = input.varUInt();
				if (place > text.length) wrong(`offset ${place} in groupConcat state: exceeds data size ${text.length}`);
				if (i > 0 && place < places[i - 1]!)
					wrong(`offsets in groupConcat state: end offset ${place} is less than start offset ${places[i - 1]}`);
				places.push(place);
			}
			if (count > 0 && places[count - 1] !== text.length)
				wrong(`offsets in groupConcat state: last offset ${places[count - 1]} is not equal to data size ${text.length}`);
		}
		return { text, places };
	}

	override clone({ text, places }: ConcatState): ConcatState {
		return { text, places: places.slice() };
	}
}

/** Values as text, where fixed strings lose the zeros at their end. */
function textReader(type: DataType, column: Column): (row: number) => string {
	if (type.id === "string") return (row) => column.get(row) as string;
	if (type.id === "fixed_string") return (row) => (column.get(row) as string).replace(/\0+$/, "");
	const serialization = getSerialization(type);
	const format = formatSettingsFrom(new Settings());
	const output = new ByteWriter();
	return (row) => {
		output.clear();
		serialization.writeText("plain", column, row, output, format);
		return output.toString();
	};
}

function concatCall(call: Call): ConcatFunction {
	const { name, parameters } = call;
	const type = oneArgument(call);
	const [delimiter = "", limit] = parameters;
	if (typeof delimiter !== "string") illegalType(`First parameter for aggregate function ${name} should be string`);
	if (parameters.length !== 2) return new ConcatFunction(type, parameters, delimiter, Number.POSITIVE_INFINITY);
	if (!isIntegerParameter(limit)) fail("BAD_ARGUMENTS", `Second parameter for aggregate function ${name} should be a positive number`);
	if (Number(limit) === 0) throw new DbError("BAD_GET", "Bad get: has uint64, requested Int64");
	if (limit < 0) fail("BAD_ARGUMENTS", `Second parameter for aggregate function ${name} should be a positive number, got: ${limit}`);
	return new ConcatFunction(type, parameters, delimiter, Number(limit));
}

export function registerOtherGroupArrays(): void {
	defineAggregate("group_array_insert_at", (call) => {
		twoArguments(call);
		return new InsertAtFunction(call);
	});
	defineAggregate(
		"group_array_moving_sum",
		(call) => new MovingFunction(call.name, oneArgument(call), optionalLimit(call, "integer"), false),
		{ aliases: "moving_sum", dependsOnOrder: true },
	);
	defineAggregate(
		"group_array_moving_avg",
		(call) => new MovingFunction(call.name, oneArgument(call), optionalLimit(call, "integer"), true),
		{ aliases: "moving_avg", dependsOnOrder: true },
	);
	defineAggregate("group_array_sorted", (call) => {
		const type = oneArgument(call);
		const { name, parameters } = call;
		if (parameters.length === 0) fail("BAD_ARGUMENTS", `Parameter for aggregate function ${name} should have limit argument`);
		if (parameters.length > 1) wrongCount(`Function ${name} does not support this number of arguments`);
		return new SortedArrayFunction(type, parameters, limitParameter(call));
	});
	defineAggregate("group_concat", concatCall, { dependsOnOrder: true });
}
