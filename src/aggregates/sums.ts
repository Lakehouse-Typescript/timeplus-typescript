import {
	type Column,
	type ColumnBuilder,
	type ColumnNullable,
	ColumnTuple,
	ColumnVector,
	ColumnWide,
	type VectorBuilder,
} from "../columns/index.ts";
import type { ByteReader, ByteWriter } from "../common/bytes.ts";
import { DbError, fail } from "../common/errors.ts";
import { floatToWide } from "../functions/core/extended.ts";
import {
	type DataType,
	DecimalType,
	type FloatType,
	type IntegerType,
	isDecimal,
	isFloat,
	isInteger,
	TupleType,
	types,
} from "../types/index.ts";
import type { AggregateFunction, GroupedStates } from "./aggregate-function.ts";
import {
	alignedBytes,
	CHUNK,
	decimalScale,
	decimalToNumber,
	floatReader,
	floatsOf,
	floatToInt64,
	floatToUInt64,
	IntegerTotals,
	maskedFloats,
	numberForm,
	sumInLanes,
	sumInLanes32,
	wideToNumber,
	writePicked,
} from "./numbers.ts";
import {
	BoundAggregate,
	BoundStates,
	type Call,
	defineAggregate,
	grown,
	illegalType,
	type MaskedStates,
	type NullOptions,
	noParameters,
	oneArgument,
	type RowStep,
	twoArguments,
	wrongCount,
} from "./support.ts";
import { type ValueCodec, valueCodec } from "./value-codec.ts";

/** Ones in rows `[start, end)`. */
export function countOnes(mask: Uint8Array, start: number, end: number): number {
	let count = 0;
	for (let i = start; i < end; i++) count += (mask[i]! + 255) >> 8;
	return count;
}

export interface CountState {
	count: number;
}

/** Counts rows, or rows that are not null if the argument is nullable. States are the same for all types of arguments. */
export class CountFunction extends BoundAggregate<CountState> {
	readonly resultType = types.uint64;
	readonly countsNulls: boolean;

	constructor(name: string, argumentTypes: readonly DataType[]) {
		super(name, argumentTypes);
		this.countsNulls = argumentTypes[0]?.id !== "nullable";
	}

	create(): CountState {
		return { count: 0 };
	}

	override get stateKey(): string {
		return this.name;
	}

	override withNulls({ argumentTypes }: NullOptions): AggregateFunction {
		if (argumentTypes[0]!.id !== "nullable")
			throw new DbError("LOGICAL_ERROR", "Logical error: not Nullable data type passed to AggregateFunctionCountNotNullUnary");
		return new CountFunction(this.name, argumentTypes.slice(0, 1)) as AggregateFunction;
	}

	bindBy(args: readonly Column[], step: number): RowStep<CountState> {
		if (this.countsNulls) {
			return (state) => {
				state.count += step;
			};
		}
		const { nulls } = args[0] as ColumnNullable;
		return (state, row) => {
			if (nulls[row] === 0) state.count += step;
		};
	}

	bind(args: readonly Column[]): RowStep<CountState> {
		return this.bindBy(args, 1);
	}

	override bindNegate(args: readonly Column[]): RowStep<CountState> {
		return this.bindBy(args, -1);
	}

	merge(state: CountState, other: CountState): void {
		state.count += other.count;
	}

	result(state: CountState, output: ColumnBuilder): void {
		output.append(BigInt(state.count));
	}

	serialize(state: CountState, output: ByteWriter): void {
		output.varUInt(state.count < 0 ? BigInt(state.count) : state.count);
	}

	deserialize(input: ByteReader): CountState {
		return { count: Number(BigInt.asIntN(64, input.varUInt64())) };
	}

	override clone(state: CountState): CountState {
		return { count: state.count };
	}

	override createGroups(): GroupedStates<CountState> {
		return new CountGroups(this);
	}
}

/** Numbers that are integers in floats as a column of uint64. */
export function uint64Column(values: Float64Array): ColumnVector {
	const words = new Int32Array(values.length * 2);
	for (let i = 0; i < values.length; i++) {
		words[2 * i] = values[i]!;
		words[2 * i + 1] = Math.floor(values[i]! / 4294967296);
	}
	return new ColumnVector("u64", new BigUint64Array(words.buffer));
}

function addSaved(sums: Float64Array | Float32Array, values: Float64Array | Float32Array, groups: Uint32Array): void {
	for (let i = 0; i < values.length; i++) sums[groups[i]!]! += values[i]!;
}

class CountGroups implements MaskedStates<CountState> {
	readonly #function: CountFunction;
	#counts = new Float64Array(16);

	constructor(aggregate: CountFunction) {
		this.#function = aggregate;
	}

	ensure(count: number): void {
		this.#counts = grown(this.#counts, count);
	}

	#nulls(args: readonly Column[]): Uint8Array | undefined {
		return this.#function.countsNulls ? undefined : (args[0] as ColumnNullable).nulls;
	}

	add(groups: Uint32Array, args: readonly Column[], start: number, end: number, delta?: Int8Array): void {
		const counts = this.#counts;
		const nulls = this.#nulls(args);
		if (!nulls && !delta) for (let row = start; row < end; row++) counts[groups[row]!]!++;
		else if (nulls && !delta) for (let row = start; row < end; row++) counts[groups[row]!]! += (256 - nulls[row]!) >> 8;
		else for (let row = start; row < end; row++) if (!nulls || nulls[row] === 0) counts[groups[row]!]! += delta ? delta[row]! : 1;
	}

	addToOne(group: number, args: readonly Column[], start: number, end: number, delta?: Int8Array): void {
		const nulls = this.#nulls(args);
		let count = nulls || delta ? 0 : end - start;
		if (delta) {
			for (let row = start; row < end; row++) if (!nulls || nulls[row] === 0) count += delta[row]!;
		} else if (nulls) count = end - start - countOnes(nulls, start, end);
		this.#counts[group]! += count;
	}

	addToOneWhere(group: number, args: readonly Column[], start: number, end: number, mask: Uint8Array, delta?: Int8Array): void {
		const nulls = this.#nulls(args);
		let count = 0;
		if (delta) {
			for (let row = start; row < end; row++) if (mask[row - start] !== 0 && (!nulls || nulls[row] === 0)) count += delta[row]!;
		} else if (!nulls) count = countOnes(mask, 0, end - start);
		else for (let row = start; row < end; row++) count += mask[row - start]! & ((256 - nulls[row]!) >> 8);
		this.#counts[group]! += count;
	}

	results(groups: Uint32Array): Column {
		const values = new Float64Array(groups.length);
		for (let i = 0; i < groups.length; i++) values[i] = this.#counts[groups[i]!]!;
		return uint64Column(values);
	}

	get(group: number): CountState {
		return { count: this.#counts[group]! };
	}

	merge(group: number, state: CountState): void {
		this.#counts[group]! += state.count;
	}

	save(groups: Uint32Array, output: ByteWriter): void {
		writePicked(output, this.#counts, groups);
	}

	mergeSaved(input: ByteReader, groups: Uint32Array, count: number): void {
		addSaved(this.#counts, new Float64Array(alignedBytes(input, 8 * count)), groups);
	}

	reset(group: number): void {
		this.#counts[group] = 0;
	}
}

/** The type of sums that do not run over soon: 64 bits, or that of the argument if it is wider. */
export function nearestType(type: DataType): DataType {
	if (isDecimal(type)) return DecimalType.widest(type.id === "decimal256" ? "decimal256" : "decimal128", type.scale);
	if (isFloat(type)) return types.float64;
	const form = numberForm(type);
	if (form === "wide") return type;
	return /^i/.test((type as IntegerType).kind) ? types.int64 : types.uint64;
}

/** The same numbers without the meaning of an enum or a bool. */
export function numericBase(type: DataType): DataType {
	switch (type.id) {
		case "bool":
			return types.uint8;
		case "enum8":
			return types.int8;
		case "enum16":
			return types.int16;
	}
	return type;
}

/** Integers, floats, enums and bool: what `createWithNumericType` takes. */
export function isNumericArgument(type: DataType): boolean {
	const base = numericBase(type);
	return isInteger(base) || isFloat(base);
}

export interface FloatSum {
	sum: number;
}

export interface IntegerSum {
	sum: bigint;
}

/** Sums of floats. */
export class FloatSumFunction extends BoundAggregate<FloatSum> {
	readonly resultType: FloatType;
	readonly #single: boolean;

	constructor(name: string, argumentTypes: readonly DataType[], resultType: FloatType) {
		super(name, argumentTypes);
		this.resultType = resultType;
		this.#single = resultType.kind === "f32";
	}

	create(): FloatSum {
		return { sum: 0 };
	}

	bind(args: readonly Column[]): RowStep<FloatSum> {
		const read = floatReader(this.argumentTypes[0]!, args[0]!);
		if (this.#single) {
			return (state, row) => {
				state.sum = Math.fround(state.sum + read(row));
			};
		}
		return (state, row) => {
			state.sum += read(row);
		};
	}

	override bindNegate(args: readonly Column[]): RowStep<FloatSum> {
		const read = floatReader(this.argumentTypes[0]!, args[0]!);
		const single = this.#single;
		return (state, row) => {
			state.sum = single ? Math.fround(state.sum - read(row)) : state.sum - read(row);
		};
	}

	merge(state: FloatSum, other: FloatSum): void {
		state.sum = this.#single ? Math.fround(state.sum + other.sum) : state.sum + other.sum;
	}

	result(state: FloatSum, output: ColumnBuilder): void {
		output.append(state.sum);
	}

	serialize(state: FloatSum, output: ByteWriter): void {
		if (this.#single) output.f32(state.sum);
		else output.f64(state.sum);
	}

	deserialize(input: ByteReader): FloatSum {
		return { sum: this.#single ? input.f32() : input.f64() };
	}

	override clone(state: FloatSum): FloatSum {
		return { sum: state.sum };
	}

	override createGroups(): GroupedStates<FloatSum> {
		return new FloatSumGroups(this.#single);
	}
}

export class FloatSumGroups implements MaskedStates<FloatSum> {
	sums: Float64Array | Float32Array;
	/** Sums up a block on its own and then adds it, as averages do. */
	readonly #apart: boolean;

	constructor(single: boolean, apart = false) {
		this.sums = single ? new Float32Array(16) : new Float64Array(16);
		this.#apart = apart;
	}

	ensure(count: number): void {
		this.sums = grown(this.sums, count);
	}

	add(groups: Uint32Array, args: readonly Column[], start: number, end: number, delta?: Int8Array): void {
		const { sums } = this;
		const { data } = args[0] as ColumnVector;
		for (let from = start; from < end; from += CHUNK) {
			const count = Math.min(CHUNK, end - from);
			const values = maskedFloats(floatsOf(data, from, from + count), count, from, undefined, 0, delta);
			for (let i = 0; i < count; i++) sums[groups[from + i]!]! += values[i]!;
		}
	}

	#one(group: number, args: readonly Column[], start: number, end: number, mask?: Uint8Array, delta?: Int8Array): void {
		const { sums } = this;
		const { data } = args[0] as ColumnVector;
		const add = sums instanceof Float32Array ? sumInLanes32 : sumInLanes;
		if (this.#apart) sums[group]! += add(0, data, start, end, mask, delta);
		else sums[group] = add(sums[group]!, data, start, end, mask, delta);
	}

	addToOne(group: number, args: readonly Column[], start: number, end: number, delta?: Int8Array): void {
		this.#one(group, args, start, end, undefined, delta);
	}

	addToOneWhere(group: number, args: readonly Column[], start: number, end: number, mask: Uint8Array, delta?: Int8Array): void {
		this.#one(group, args, start, end, mask, delta);
	}

	results(groups: Uint32Array): Column {
		const { sums } = this;
		const result = sums instanceof Float32Array ? new Float32Array(groups.length) : new Float64Array(groups.length);
		for (let i = 0; i < groups.length; i++) result[i] = sums[groups[i]!]!;
		return new ColumnVector(sums instanceof Float32Array ? "f32" : "f64", result);
	}

	get(group: number): FloatSum {
		return { sum: this.sums[group]! };
	}

	merge(group: number, state: FloatSum): void {
		this.sums[group]! += state.sum;
	}

	save(groups: Uint32Array, output: ByteWriter): void {
		writePicked(output, this.sums, groups);
	}

	mergeSaved(input: ByteReader, groups: Uint32Array, count: number): void {
		const { sums } = this;
		const bytes = alignedBytes(input, sums.BYTES_PER_ELEMENT * count);
		addSaved(sums, sums instanceof Float32Array ? new Float32Array(bytes) : new Float64Array(bytes), groups);
	}

	reset(group: number): void {
		this.sums[group] = 0;
	}
}

/** Reads integers of any width as bigints. */
function bigReader(type: DataType, column: Column): (row: number) => bigint {
	if (numberForm(type) === "small") return (row) => BigInt(column.get(row) as number);
	return (row) => column.get(row) as bigint;
}

/** Sums of integers and decimals, modulo the size of the result. */
export class IntegerSumFunction extends BoundAggregate<IntegerSum> {
	readonly resultType: DataType;
	readonly #codec: ValueCodec;
	readonly #wrap: (value: bigint) => bigint;
	readonly #isSmall: boolean;

	constructor(name: string, argumentTypes: readonly DataType[], resultType: DataType) {
		super(name, argumentTypes);
		this.resultType = resultType;
		this.#codec = valueCodec(resultType);
		const { kind } = resultType as IntegerType;
		const bits = Number(kind.slice(1));
		this.#wrap = kind.startsWith("i") ? (value) => BigInt.asIntN(bits, value) : (value) => BigInt.asUintN(bits, value);
		this.#isSmall = bits < 64;
	}

	create(): IntegerSum {
		return { sum: 0n };
	}

	bind(args: readonly Column[]): RowStep<IntegerSum> {
		const read = bigReader(this.argumentTypes[0]!, args[0]!);
		return (state, row) => {
			state.sum += read(row);
		};
	}

	override bindNegate(args: readonly Column[]): RowStep<IntegerSum> {
		const read = bigReader(this.argumentTypes[0]!, args[0]!);
		return (state, row) => {
			state.sum -= read(row);
		};
	}

	merge(state: IntegerSum, other: IntegerSum): void {
		state.sum = this.#wrap(state.sum + other.sum);
	}

	/** The sum as a value of the result type. */
	value(state: IntegerSum): bigint {
		return this.#wrap(state.sum);
	}

	result(state: IntegerSum, output: ColumnBuilder): void {
		const value = this.#wrap(state.sum);
		output.append(this.#isSmall ? Number(value) : value);
	}

	serialize(state: IntegerSum, output: ByteWriter): void {
		const value = this.#wrap(state.sum);
		this.#codec.write(this.#isSmall ? Number(value) : value, output);
	}

	deserialize(input: ByteReader): IntegerSum {
		return { sum: BigInt(this.#codec.read(input) as number | bigint) };
	}

	override clone(state: IntegerSum): IntegerSum {
		return { sum: state.sum };
	}

	override createGroups(): GroupedStates<IntegerSum> {
		if (numberForm(this.argumentTypes[0]!) === "wide" || this.#isSmall) return new WrappingStates(this);
		return new IntegerSumGroups(this);
	}
}

/** Keeps sums of wide integers from growing without end. */
class WrappingStates extends BoundStates<IntegerSum> {
	#wrapAll(groups: Iterable<IntegerSum>): void {
		for (const state of groups) state.sum = (this.aggregate as IntegerSumFunction).value(state);
	}

	override addToOne(group: number, args: readonly Column[], start: number, end: number, delta?: Int8Array): void {
		super.addToOne(group, args, start, end, delta);
		this.#wrapAll([this.states[group]!]);
	}
}

export class IntegerSumGroups implements MaskedStates<IntegerSum> {
	readonly #function: IntegerSumFunction;
	readonly totals: IntegerTotals;

	constructor(aggregate: IntegerSumFunction) {
		this.#function = aggregate;
		this.totals = new IntegerTotals(isDecimal(aggregate.resultType) && aggregate.resultType.id !== "decimal64");
	}

	ensure(count: number): void {
		this.totals.ensure(count);
	}

	add(groups: Uint32Array, args: readonly Column[], start: number, end: number, delta?: Int8Array): void {
		this.totals.add(groups, args[0] as ColumnVector, start, end, delta);
	}

	addToOne(group: number, args: readonly Column[], start: number, end: number, delta?: Int8Array): void {
		this.totals.addToOne(group, args[0] as ColumnVector, start, end, undefined, delta);
	}

	addToOneWhere(group: number, args: readonly Column[], start: number, end: number, mask: Uint8Array, delta?: Int8Array): void {
		this.totals.addToOne(group, args[0] as ColumnVector, start, end, mask, delta);
	}

	results(groups: Uint32Array): Column {
		return integerColumn(this.#function.resultType, this.totals.toWords(groups));
	}

	get(group: number): IntegerSum {
		return { sum: this.#function.value({ sum: this.totals.get(group) }) };
	}

	merge(group: number, state: IntegerSum): void {
		this.totals.addValue(group, this.#function.value(state));
	}

	save(groups: Uint32Array, output: ByteWriter): void {
		output.raw(this.totals.toWords(groups));
	}

	mergeSaved(input: ByteReader, groups: Uint32Array, count: number): void {
		this.totals.addWords(groups, new Int32Array(alignedBytes(input, this.totals.width * count)), count);
	}

	reset(group: number): void {
		this.totals.reset(group);
	}
}

function integerColumn(type: DataType, words: BigUint64Array): Column {
	const { kind } = type as IntegerType;
	if (kind === "u64") return new ColumnVector(kind, words);
	if (kind === "i64") return new ColumnVector(kind, new BigInt64Array(words.buffer));
	return new ColumnWide(kind as "i128", words);
}

export type SumFunction = FloatSumFunction | IntegerSumFunction;

/** The sum of one argument into a given type. */
export function makeSum(name: string, types: readonly DataType[], resultType: DataType): SumFunction {
	return isFloat(resultType) ? new FloatSumFunction(name, types, resultType) : new IntegerSumFunction(name, types, resultType);
}

function illegalArgument(type: DataType, name: string): never {
	return illegalType(`Illegal type ${type.name} of argument for aggregate function ${name}`);
}

function checkedSum(call: Call, resultOf: (type: DataType) => DataType): SumFunction {
	const [type] = call.types;
	if (!isDecimal(type!) && !isNumericArgument(type!)) illegalArgument(type!, call.name);
	return makeSum(call.name, call.types, resultOf(type!));
}

function sameSizeType(type: DataType): DataType {
	return isDecimal(type) ? DecimalType.widest(type.id, type.scale) : numericBase(type);
}

export interface KahanSum {
	sum: number;
	compensation: number;
}

function kahanMerge(state: KahanSum, sum: number, compensation: number): void {
	const raw = state.sum + sum;
	const compensated = raw - state.sum;
	const compensations = sum - compensated + (state.sum - (raw - compensated)) + state.compensation + compensation;
	state.sum = raw + compensations;
	state.compensation = compensations - (state.sum - raw);
}

/** Sums that keep track of the digits which get lost. */
export class KahanSumFunction extends BoundAggregate<KahanSum> {
	readonly resultType = types.float64;

	create(): KahanSum {
		return { sum: 0, compensation: 0 };
	}

	bind(args: readonly Column[]): RowStep<KahanSum> {
		const read = floatReader(this.argumentTypes[0]!, args[0]!);
		return (state, row) => kahanAdd(state, read(row));
	}

	merge(state: KahanSum, other: KahanSum): void {
		kahanMerge(state, other.sum, other.compensation);
	}

	result(state: KahanSum, output: ColumnBuilder): void {
		output.append(state.sum);
	}

	serialize(state: KahanSum, output: ByteWriter): void {
		output.f64(state.sum);
		output.f64(state.compensation);
	}

	deserialize(input: ByteReader): KahanSum {
		return { sum: input.f64(), compensation: input.f64() };
	}

	override clone(state: KahanSum): KahanSum {
		return { ...state };
	}

	override createGroups(): GroupedStates<KahanSum> {
		return new KahanStates(this);
	}
}

function kahanAdd(state: KahanSum, value: number): void {
	const compensated = value - state.compensation;
	const sum = state.sum + compensated;
	state.compensation = sum - state.sum - compensated;
	state.sum = sum;
}

/** A block in one group is summed up in four lanes. */
class KahanStates extends BoundStates<KahanSum> {
	#one(
		group: number,
		args: readonly Column[],
		start: number,
		end: number,
		mask: Uint8Array | undefined,
		delta: Int8Array | undefined,
	): void {
		const read = floatReader(this.aggregate.argumentTypes[0]!, args[0]!);
		const parts = Array.from({ length: 4 }, () => this.aggregate.create());
		const state = this.states[group]!;
		const unrolled = start + Math.floor((end - start) / 4) * 4;
		let row = start;
		for (; row < unrolled; row++)
			if (mask?.[row - start] !== 0) kahanAdd(parts[(row - start) & 3]!, delta ? read(row) * delta[row]! : read(row));
		for (const part of parts) kahanMerge(state, part.sum, part.compensation);
		for (; row < end; row++) if (mask?.[row - start] !== 0) kahanAdd(state, delta ? read(row) * delta[row]! : read(row));
	}

	override addToOne(group: number, args: readonly Column[], start: number, end: number, delta?: Int8Array): void {
		this.#one(group, args, start, end, undefined, delta);
	}

	addToOneWhere(group: number, args: readonly Column[], start: number, end: number, mask: Uint8Array, delta?: Int8Array): void {
		this.#one(group, args, start, end, mask, delta);
	}
}

export interface Average {
	sum: number | bigint;
	count: number;
}

/** Averages, and `sum_count`, which gives both parts. */
export class AverageFunction extends BoundAggregate<Average> {
	readonly resultType: DataType;
	readonly total: SumFunction;
	readonly givesParts: boolean;

	constructor(name: string, argumentTypes: readonly DataType[]) {
		super(name, argumentTypes);
		this.total = makeSum(name, argumentTypes, nearestType(argumentTypes[0]!));
		this.givesParts = name === "sum_count";
		this.resultType = this.givesParts ? new TupleType([this.total.resultType, types.uint64]) : types.float64;
	}

	create(): Average {
		return { sum: this.total instanceof FloatSumFunction ? 0 : 0n, count: 0 };
	}

	bind(args: readonly Column[]): RowStep<Average> {
		const add = this.total.bind(args) as RowStep<unknown>;
		return (state, row) => {
			add(state, row);
			state.count++;
		};
	}

	override bindNegate(args: readonly Column[]): RowStep<Average> {
		const take = this.total.bindNegate(args) as RowStep<unknown>;
		return (state, row) => {
			take(state, row);
			state.count--;
		};
	}

	merge(state: Average, other: Average): void {
		this.total.merge(state as never, other as never);
		state.count += other.count;
	}

	#average(state: Average): number {
		if (typeof state.sum === "number") return state.sum / state.count;
		const sum = (this.total as IntegerSumFunction).value(state as IntegerSum);
		const argument = this.argumentTypes[0]!;
		return (isDecimal(argument) ? decimalToNumber(sum, argument.scale) : wideToNumber(sum)) / state.count;
	}

	result(state: Average, output: ColumnBuilder): void {
		if (this.givesParts) {
			const sum = typeof state.sum === "number" ? state.sum : (this.total as IntegerSumFunction).value(state as IntegerSum);
			output.append([sum, BigInt(state.count)]);
		} else output.append(this.#average(state));
	}

	serialize(state: Average, output: ByteWriter): void {
		this.total.serialize(state as never, output);
		output.varUInt(state.count < 0 ? BigInt(state.count) : state.count);
	}

	deserialize(input: ByteReader): Average {
		const { sum } = this.total.deserialize(input);
		return { sum, count: Number(BigInt.asIntN(64, input.varUInt64())) };
	}

	override clone(state: Average): Average {
		return { sum: state.sum, count: state.count };
	}

	override createGroups(): GroupedStates<Average> {
		return numberForm(this.argumentTypes[0]!) === "wide" ? new BoundStates(this) : new AverageGroups(this);
	}
}

class AverageGroups implements MaskedStates<Average> {
	readonly #function: AverageFunction;
	readonly #sums: FloatSumGroups | IntegerSumGroups;
	#counts = new Float64Array(16);

	constructor(aggregate: AverageFunction) {
		this.#function = aggregate;
		const { total } = aggregate;
		this.#sums = total instanceof FloatSumFunction ? new FloatSumGroups(false, true) : new IntegerSumGroups(total);
	}

	ensure(count: number): void {
		this.#sums.ensure(count);
		this.#counts = grown(this.#counts, count);
	}

	add(groups: Uint32Array, args: readonly Column[], start: number, end: number, delta?: Int8Array): void {
		this.#sums.add(groups, args, start, end, delta);
		const counts = this.#counts;
		if (delta) for (let row = start; row < end; row++) counts[groups[row]!]! += delta[row]!;
		else for (let row = start; row < end; row++) counts[groups[row]!]!++;
	}

	addToOne(group: number, args: readonly Column[], start: number, end: number, delta?: Int8Array): void {
		this.#sums.addToOne(group, args, start, end, delta);
		let count = end - start;
		if (delta) for (let row = start; row < end; row++) count += delta[row]! - 1;
		this.#counts[group]! += count;
	}

	addToOneWhere(group: number, args: readonly Column[], start: number, end: number, mask: Uint8Array, delta?: Int8Array): void {
		this.#sums.addToOneWhere(group, args, start, end, mask, delta);
		let count = countOnes(mask, 0, end - start);
		if (delta) for (let row = start; row < end; row++) if (mask[row - start] !== 0) count += delta[row]! - 1;
		this.#counts[group]! += count;
	}

	results(groups: Uint32Array): Column {
		const counts = this.#counts;
		if (this.#function.givesParts) {
			const chosen = new Float64Array(groups.length);
			for (let i = 0; i < groups.length; i++) chosen[i] = counts[groups[i]!]!;
			return new ColumnTuple([this.#sums.results(groups), uint64Column(chosen)]);
		}
		const result = new Float64Array(groups.length);
		const sums = this.#sums;
		if (sums instanceof FloatSumGroups) {
			const values = sums.sums;
			for (let i = 0; i < groups.length; i++) result[i] = values[groups[i]!]! / counts[groups[i]!]!;
		} else {
			const { totals } = sums;
			totals.carry();
			const argument = this.#function.argumentTypes[0]!;
			const signed = (this.#function.total.resultType as IntegerType).kind.startsWith("i");
			const scale = isDecimal(argument) ? Number(10n ** BigInt(argument.scale)) : 0;
			for (let i = 0; i < groups.length; i++) {
				const sum = totals.getFloat(groups[i]!, signed);
				result[i] = (scale ? sum / scale : sum) / counts[groups[i]!]!;
			}
		}
		return new ColumnVector("f64", result);
	}

	get(group: number): Average {
		return { sum: this.#sums.get(group).sum, count: this.#counts[group]! };
	}

	merge(group: number, state: Average): void {
		this.#sums.merge(group, state as never);
		this.#counts[group]! += state.count;
	}

	save(groups: Uint32Array, output: ByteWriter): void {
		this.#sums.save(groups, output);
		writePicked(output, this.#counts, groups);
	}

	mergeSaved(input: ByteReader, groups: Uint32Array, count: number): void {
		this.#sums.mergeSaved(input, groups, count);
		addSaved(this.#counts, new Float64Array(alignedBytes(input, 8 * count)), groups);
	}

	reset(group: number): void {
		this.#sums.reset(group);
		this.#counts[group] = 0;
	}
}

type Cast = (row: number) => number | bigint;

/** Reads numbers of one type as `static_cast` to another one does. */
function castReader(from: DataType, to: DataType, column: Column): Cast {
	if (isFloat(to)) return floatReader(from, column);
	const { kind } = to as IntegerType;
	if (isFloat(from)) {
		const read = floatReader(from, column);
		if (kind === "u64") return (row) => floatToUInt64(read(row));
		if (kind === "i64") return (row) => floatToInt64(read(row));
		const single = from.id === "float32";
		return (row) => floatToWide(read(row), single);
	}
	return bigReader(from, column);
}

export interface WeightedAverage {
	sum: IntegerSum | FloatSum;
	weight: IntegerSum | FloatSum;
}

/** The average of values with weights. The type of the sum is that of the wider argument, which cuts floats off for some pairs of types. */
export class WeightedAverageFunction extends BoundAggregate<WeightedAverage> {
	readonly resultType = types.float64;
	readonly #sum: SumFunction;
	readonly #weight: SumFunction;
	readonly #sumScale: number;
	readonly #weightScale: number;

	constructor(name: string, argumentTypes: readonly [DataType, DataType]) {
		super(name, argumentTypes);
		const [value, weight] = argumentTypes;
		const fieldType = (type: DataType) => (!isDecimal(type) && numberForm(type) === "wide" ? types.float64 : nearestType(type));
		const size = (type: DataType) => (type.id === "decimal256" ? 32 : isDecimal(type) ? 16 : 8);
		const valueField = fieldType(value);
		const weightField = fieldType(weight);
		this.#sum = makeSum(name, argumentTypes, size(valueField) > size(weightField) ? valueField : weightField);
		this.#weight = makeSum(name, argumentTypes, weightField);
		this.#sumScale = decimalScale(value) + decimalScale(weight);
		this.#weightScale = decimalScale(weight);
	}

	create(): WeightedAverage {
		return { sum: this.#sum.create(), weight: this.#weight.create() };
	}

	bind(args: readonly Column[]): RowStep<WeightedAverage> {
		const [value, weight] = this.argumentTypes as [DataType, DataType];
		const left = castReader(value, this.#sum.resultType, args[0]!);
		const right = castReader(weight, this.#sum.resultType, args[1]!);
		const weights = castReader(weight, this.#weight.resultType, args[1]!);
		return ({ sum, weight }, row) => {
			(sum as IntegerSum).sum += ((left(row) as bigint) * (right(row) as bigint)) as bigint;
			(weight as IntegerSum).sum += weights(row) as bigint;
		};
	}

	merge(state: WeightedAverage, other: WeightedAverage): void {
		this.#sum.merge(state.sum as never, other.sum as never);
		this.#weight.merge(state.weight as never, other.weight as never);
	}

	result(state: WeightedAverage, output: ColumnBuilder): void {
		const part = (total: SumFunction, sum: IntegerSum | FloatSum, scale: number): number => {
			if (total instanceof FloatSumFunction) return sum.sum as number;
			const value = total.value(sum as IntegerSum);
			return isDecimal(total.resultType) ? decimalToNumber(value, scale) : wideToNumber(value);
		};
		output.append(part(this.#sum, state.sum, this.#sumScale) / part(this.#weight, state.weight, this.#weightScale));
	}

	serialize(state: WeightedAverage, output: ByteWriter): void {
		this.#sum.serialize(state.sum as never, output);
		if (this.#weight.resultType === types.uint64) output.varUInt((this.#weight as IntegerSumFunction).value(state.weight as IntegerSum));
		else this.#weight.serialize(state.weight as never, output);
	}

	deserialize(input: ByteReader): WeightedAverage {
		const sum = this.#sum.deserialize(input);
		return { sum, weight: this.#weight.resultType === types.uint64 ? { sum: input.varUInt64() } : this.#weight.deserialize(input) };
	}

	override clone(state: WeightedAverage): WeightedAverage {
		return { sum: { ...state.sum }, weight: { ...state.weight } } as WeightedAverage;
	}
}

const bitOperations = {
	group_bit_and: { start: -1, small: (a: number, b: number) => a & b, big: (a: bigint, b: bigint) => a & b },
	group_bit_or: { start: 0, small: (a: number, b: number) => a | b, big: (a: bigint, b: bigint) => a | b },
	group_bit_xor: { start: 0, small: (a: number, b: number) => a ^ b, big: (a: bigint, b: bigint) => a ^ b },
} as const;

interface Bits {
	value: number | bigint;
}

class BitwiseFunction extends BoundAggregate<Bits> {
	readonly resultType: IntegerType;
	readonly #start: number | bigint;
	readonly #operate: (a: never, b: never) => number | bigint;
	readonly #codec: ValueCodec;

	constructor(name: keyof typeof bitOperations, type: DataType) {
		super(name, [type]);
		this.resultType = numericBase(type) as IntegerType;
		const { start, small, big } = bitOperations[name];
		const { bits, isBig } = this.resultType;
		this.#start = isBig ? BigInt.asUintN(bits, BigInt(start)) : start === 0 ? 0 : 2 ** bits - 1;
		this.#operate = isBig ? big : bits === 32 ? (a: number, b: number) => small(a, b) >>> 0 : small;
		this.#codec = valueCodec(this.resultType);
	}

	create(): Bits {
		return { value: this.#start };
	}

	bind(args: readonly Column[]): RowStep<Bits> {
		const [column] = args as [Column];
		const operate = this.#operate;
		if (column instanceof ColumnWide) {
			return (state, row) => {
				state.value = operate(state.value as never, column.get(row) as never);
			};
		}
		const { data } = column as ColumnVector;
		return (state, row) => {
			state.value = operate(state.value as never, data[row] as never);
		};
	}

	merge(state: Bits, other: Bits): void {
		state.value = this.#operate(state.value as never, other.value as never);
	}

	result(state: Bits, output: ColumnBuilder): void {
		(output as VectorBuilder).append(state.value);
	}

	serialize(state: Bits, output: ByteWriter): void {
		this.#codec.write(state.value, output);
	}

	deserialize(input: ByteReader): Bits {
		return { value: this.#codec.read(input) as number | bigint };
	}

	override clone(state: Bits): Bits {
		return { value: state.value };
	}
}

const isAverageArgument = (type: DataType) => isInteger(type) || isFloat(type) || isDecimal(type) || type.id === "bool";

function unaryNumber(call: Call): DataType {
	noParameters(call);
	return oneArgument(call);
}

/** Functions for changelogs have one more argument: how often a row came (1) or went away (-1). */
function withDelta(call: Call): void {
	noParameters(call);
	twoArguments(call);
}

export function registerSums(): void {
	const count = (most: number) => (call: Call) => {
		noParameters(call);
		if (call.types.length > most) {
			wrongCount(`Aggregate function ${call.name} requires ${most === 1 ? "zero or one argument" : "zero, one, or two arguments"}`);
		}
		return new CountFunction(call.name, call.types);
	};
	defineAggregate("count", count(1), { defaultWhenEmpty: true });
	defineAggregate("__count_retract", count(2), { defaultWhenEmpty: true });

	const sums: [string, (call: Call) => AggregateFunction][] = [
		["sum", (call) => checkedSum(call, nearestType)],
		["sum_with_overflow", (call) => checkedSum(call, sameSizeType)],
		[
			"sum_kahan",
			(call) => {
				const [type] = call.types;
				if (isNumericArgument(type!)) return new KahanSumFunction(call.name, call.types);
				return checkedSum(isDecimal(type!) ? { ...call, name: "sum" } : call, nearestType);
			},
		],
	];
	for (const [name, make] of sums) {
		defineAggregate(name, (call) => {
			unaryNumber(call);
			return make(call);
		});
	}
	for (const [name, make] of sums) {
		defineAggregate(`__${name}_retract`, (call) => {
			withDelta(call);
			if (name !== "sum_kahan") return make(call);
			const type = call.types[0]!;
			if (isDecimal(type)) return checkedSum({ ...call, name: "__sum_retract" }, nearestType);
			// Proton takes floats and then stops at the scale of the result
			if (isFloat(type)) fail("LOGICAL_ERROR", `Cannot get decimal scale from type ${type.name}`);
			return illegalType(`Illegal type ${type.name} of argument for aggregate function. Only float32 / double make sense for sum_kahan`);
		});
	}

	defineAggregate("avg", (call) => {
		const type = unaryNumber(call);
		if (!isAverageArgument(type)) illegalArgument(type, call.name);
		return new AverageFunction("avg", call.types);
	});
	defineAggregate("__avg_retract", (call) => {
		withDelta(call);
		if (!isAverageArgument(call.types[0]!)) illegalArgument(call.types[0]!, call.name);
		return new AverageFunction("__avg_retract", call.types);
	});
	defineAggregate("sum_count", (call) => {
		const type = unaryNumber(call);
		if (!isAverageArgument(type)) illegalArgument(type, call.name);
		return new AverageFunction("sum_count", call.types);
	});
	defineAggregate("avg_weighted", (call) => {
		noParameters(call);
		const [value, weight] = twoArguments(call);
		if (!isAverageArgument(value) || !isAverageArgument(weight))
			illegalType(`Types ${value.name} and ${weight.name} are non-conforming as arguments for aggregate function ${call.name}`);
		return new WeightedAverageFunction(call.name, [value, weight]);
	});

	for (const name of Object.keys(bitOperations) as (keyof typeof bitOperations)[]) {
		defineAggregate(name, (call) => {
			const type = unaryNumber(call);
			const isNumber = isInteger(type) || isFloat(type) || type.id === "bool";
			if (!isNumber && !["uuid", "ipv4", "ipv6"].includes(type.id)) {
				illegalType(
					`The type ${type.name} of argument for aggregate function ${call.name} is illegal, because it cannot be used in bitwise operations`,
				);
			}
			const base = numericBase(type);
			if (!isInteger(base) || base.signed) illegalArgument(type, call.name);
			return new BitwiseFunction(name, type);
		});
	}
}
