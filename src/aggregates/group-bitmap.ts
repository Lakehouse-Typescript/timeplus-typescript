/** `group_bitmap`, and the functions that combine the sets it makes. */
import type { Column, ColumnAggregateState, ColumnBuilder, ColumnVector } from "../columns/index.ts";
import type { ByteReader, ByteWriter } from "../common/bytes.ts";
import { type DataType, isInteger, types } from "../types/index.ts";
import { type AggregateFunction, AggregateFunctionType } from "./aggregate-function.ts";
import { BitmapSet, type SetNumbers } from "./bitmap-set.ts";
import { numericWidth } from "./numbers.ts";
import { BoundAggregate, type Call, defineAggregate, illegalType, noParameters, oneArgument, type RowStep } from "./support.ts";

/** How numbers of a type are kept in sets; nothing for other types. */
export function setNumbersOf(type: DataType): SetNumbers | undefined {
	if (type.id === "bool") return { bytes: 1, signed: false };
	if (!isInteger(type) || type.bits > 64) return undefined;
	return { bytes: type.bits / 8, signed: type.signed };
}

abstract class SetFunction extends BoundAggregate<BitmapSet> {
	/** The type of the numbers in the sets. The size of a set has it as well. */
	readonly resultType: DataType;
	readonly #numbers: SetNumbers;

	constructor(name: string, argumentType: DataType, numberType: DataType) {
		super(name, [argumentType]);
		this.resultType = numberType.id === "bool" ? types.uint8 : numberType;
		this.#numbers = setNumbersOf(numberType)!;
	}

	create(): BitmapSet {
		return new BitmapSet(this.#numbers);
	}

	result(state: BitmapSet, output: ColumnBuilder): void {
		const { bytes, signed } = this.#numbers;
		if (bytes === 8) output.append(BigInt(state.size));
		else output.append(Number(signed ? BigInt.asIntN(bytes * 8, BigInt(state.size)) : BigInt.asUintN(bytes * 8, BigInt(state.size))));
	}

	serialize(state: BitmapSet, output: ByteWriter): void {
		state.write(output);
	}

	deserialize(input: ByteReader): BitmapSet {
		return BitmapSet.read(input, this.#numbers);
	}

	override clone(state: BitmapSet): BitmapSet {
		const copy = state.clone();
		copy.isStarted = state.isStarted;
		return copy;
	}
}

class GroupBitmap extends SetFunction {
	constructor(type: DataType) {
		super("group_bitmap", type, type);
	}

	bind([column]: readonly Column[]): RowStep<BitmapSet> {
		const { data } = column as ColumnVector;
		if (data.BYTES_PER_ELEMENT < 8) return (state, row) => state.add(0, (data[row] as number) >>> 0);
		const words = new Uint32Array(data.buffer, data.byteOffset, data.length * 2);
		return (state, row) => state.add(words[2 * row + 1]!, words[2 * row]!);
	}

	merge(state: BitmapSet, other: BitmapSet): void {
		state.merge(other);
	}
}

type Combine = (state: BitmapSet, other: BitmapSet) => void;

const YES = "1".charCodeAt(0);
const NO = "0".charCodeAt(0);

/** Takes sets in place of numbers. Its states are sets of the same type, except where it stands inside of another function. */
class CombinedBitmaps extends SetFunction {
	override readonly stateType: AggregateFunctionType;
	override readonly version: number;
	readonly #combine: Combine;

	constructor(name: string, type: AggregateFunctionType, combine: Combine, version = 1) {
		super(name, type, type.function.argumentTypes[0]!);
		this.stateType = type;
		this.version = version;
		this.#combine = combine;
	}

	override withVersion(version: number): AggregateFunction {
		return new CombinedBitmaps(this.name, this.stateType, this.#combine, version) as AggregateFunction;
	}

	override serialize(state: BitmapSet, output: ByteWriter): void {
		if (this.version > 0) output.u8(state.isStarted ? YES : NO);
		super.serialize(state, output);
	}

	override deserialize(input: ByteReader): BitmapSet {
		const isStarted = this.version > 0 && input.u8() === YES;
		const state = super.deserialize(input);
		state.isStarted = isStarted;
		return state;
	}

	#take(state: BitmapSet, other: BitmapSet): void {
		if (state.isStarted) this.#combine(state, other);
		else state.merge(other);
		state.isStarted = true;
	}

	bind([column]: readonly Column[]): RowStep<BitmapSet> {
		const { states } = column as ColumnAggregateState;
		return (state, row) => this.#take(state, states[row]!.state as BitmapSet);
	}

	merge(state: BitmapSet, other: BitmapSet): void {
		if (other.isStarted) this.#take(state, other);
	}
}

function makeGroupBitmap(call: Call): GroupBitmap {
	noParameters(call);
	const type = oneArgument(call);
	// as Proton asks for types that bit operations take
	if ((numericWidth(type) === 0 || type.id.startsWith("enum")) && !/^(uuid|ipv4|ipv6)$/.test(type.id)) {
		illegalType(
			`The type ${type.name} of argument for aggregate function ${call.name} is illegal, because it cannot be used in Bitmap operations`,
		);
	}
	if (!setNumbersOf(type)) illegalType(`Illegal type ${type.name} of argument for aggregate function ${call.name}`);
	return new GroupBitmap(type);
}

export function registerBitmaps(): void {
	defineAggregate("group_bitmap", makeGroupBitmap);
	const combinations: Readonly<Record<string, Combine>> = {
		group_bitmap_and: (state, other) => state.intersect(other),
		group_bitmap_or: (state, other) => state.merge(other),
		group_bitmap_xor: (state, other) => state.exclude(other),
	};
	for (const [name, combine] of Object.entries(combinations)) {
		defineAggregate(name, (call) => {
			noParameters(call);
			const type = oneArgument(call);
			if (type instanceof AggregateFunctionType && type.function.name === "group_bitmap") return new CombinedBitmaps(name, type, combine);
			return illegalType(`Illegal type ${type.name} of argument for aggregate function ${name}`);
		});
	}
}
