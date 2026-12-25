import type { AggregateStateValue, Value } from "../columns/index.ts";
import type { ByteReader, ByteWriter } from "../common/bytes.ts";
import { Settings } from "../common/settings.ts";
import { formatSettingsFrom } from "../serialization/format-settings.ts";
import { getSerialization } from "../serialization/index.ts";
import {
	type ArrayType,
	type DataType,
	type DecimalType,
	type FixedStringType,
	type IntegerType,
	type LowCardinalityType,
	type MapType,
	type NullableType,
	type TupleType,
	types,
} from "../types/index.ts";
import { type AggregateFunctionType, wrapState } from "./aggregate-function.ts";

/** Single values of one type as the bytes that states of aggregate functions hold (the form of `RowBinary`), and their order. */
export interface ValueCodec {
	write(value: Value, output: ByteWriter): void;
	read(input: ByteReader): Value;
	/** The order of `Field`s of Proton, where null and nan are neither less nor greater than anything. */
	compare(a: Value, b: Value): number;
	/** Whether two values are the same. A float is never the same as nan on its own; within other values its bits count. */
	equals(a: Value, b: Value): boolean;
}

function compareScalars(a: Value, b: Value): number {
	return a! < b! ? -1 : a! > b! ? 1 : 0;
}

function scalar(write: (value: never, output: ByteWriter) => void, read: (input: ByteReader) => Value): ValueCodec {
	return { write: write as ValueCodec["write"], read, compare: compareScalars, equals: (a, b) => a === b };
}

function wide(words: number, signed: boolean): ValueCodec {
	const bits = words * 64;
	return scalar(
		(value: bigint, output) => {
			for (let shift = 0n; shift < bits; shift += 64n) output.u64(BigInt.asUintN(64, value >> shift));
		},
		(input) => {
			let value = 0n;
			for (let shift = 0n; shift < bits; shift += 64n) value |= input.u64() << shift;
			return signed ? BigInt.asIntN(bits, value) : value;
		},
	);
}

const byKind: Record<string, ValueCodec> = {
	u8: scalar(
		(value: number, output) => output.u8(value),
		(input) => input.u8(),
	),
	i8: scalar(
		(value: number, output) => output.u8(value & 255),
		(input) => (input.u8() << 24) >> 24,
	),
	u16: scalar(
		(value: number, output) => output.u16(value),
		(input) => input.u16(),
	),
	i16: scalar(
		(value: number, output) => output.u16(value & 65535),
		(input) => (input.u16() << 16) >> 16,
	),
	u32: scalar(
		(value: number, output) => output.u32(value),
		(input) => input.u32(),
	),
	i32: scalar(
		(value: number, output) => output.i32(value),
		(input) => input.i32(),
	),
	u64: scalar(
		(value: bigint, output) => output.u64(value),
		(input) => input.u64(),
	),
	i64: scalar(
		(value: bigint, output) => output.u64(value),
		(input) => input.i64(),
	),
	f32: scalar(
		(value: number, output) => output.f32(value),
		(input) => input.f32(),
	),
	f64: scalar(
		(value: number, output) => output.f64(value),
		(input) => input.f64(),
	),
	u128: wide(2, false),
	i128: wide(2, true),
	u256: wide(4, false),
	i256: wide(4, true),
	string: scalar(
		(value: string, output) => output.string(value),
		(input) => input.string(),
	),
};

function fixed(width: number): ValueCodec {
	return scalar(
		(value: string, output) => output.text(value),
		(input) => input.text(width),
	);
}

function sameParts(a: Value, b: Value): boolean {
	if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((one, i) => sameParts(one as Value, b[i] as Value));
	return Object.is(a, b);
}

function nullable(nested: ValueCodec): ValueCodec {
	return {
		write(value, output) {
			output.u8(value === null ? 1 : 0);
			if (value !== null) nested.write(value, output);
		},
		read: (input) => (input.u8() !== 0 ? null : nested.read(input)),
		compare(a, b) {
			return a === null || b === null ? 0 : nested.compare(a, b);
		},
		equals: (a, b) => a === b || (a !== null && b !== null && nested.equals(a, b)),
	};
}

function list(element: ValueCodec): ValueCodec {
	return {
		write(value, output) {
			const elements = value as Value[];
			output.varUInt(elements.length);
			for (const one of elements) element.write(one, output);
		},
		read(input) {
			const size = input.varUInt();
			const elements: Value[] = [];
			for (let i = 0; i < size; i++) elements.push(element.read(input));
			return elements;
		},
		compare(a, b) {
			const left = a as Value[];
			const right = b as Value[];
			for (let i = 0; i < left.length && i < right.length; i++) {
				const order = element.compare(left[i]!, right[i]!);
				if (order !== 0) return order;
			}
			return Math.sign(left.length - right.length);
		},
		equals: sameParts,
	};
}

function tuple(elements: readonly ValueCodec[]): ValueCodec {
	return {
		write(value, output) {
			for (let i = 0; i < elements.length; i++) elements[i]!.write((value as Value[])[i]!, output);
		},
		read: (input) => elements.map((element) => element.read(input)),
		compare(a, b) {
			for (let i = 0; i < elements.length; i++) {
				const order = elements[i]!.compare((a as Value[])[i]!, (b as Value[])[i]!);
				if (order !== 0) return order;
			}
			return 0;
		},
		equals: sameParts,
	};
}

function make(type: DataType): ValueCodec {
	switch (type.id) {
		case "string":
			return byKind.string!;
		case "fixed_string":
			return fixed((type as FixedStringType).width);
		case "ipv6":
			return fixed(16);
		case "uuid":
			return byKind.u128!;
		case "nullable":
			return nullable(valueCodec((type as NullableType).nested));
		case "low_cardinality":
			return valueCodec((type as LowCardinalityType).nested);
		case "array":
			return list(valueCodec((type as ArrayType).nested));
		case "tuple":
			return tuple((type as TupleType).elements.map(valueCodec));
		case "map": {
			const { key, value } = type as MapType;
			return list(tuple([valueCodec(key), valueCodec(value)]));
		}
		case "nothing":
			return scalar(
				() => {},
				() => null,
			);
		case "aggregate_function": {
			const { function: aggregate } = type as AggregateFunctionType;
			return scalar(
				(value: AggregateStateValue, output) => aggregate.serialize(value.state, output),
				(input) => wrapState(aggregate.deserialize(input)),
			);
		}
	}
	return byKind[(type as IntegerType | DecimalType).kind] ?? serialized(type);
}

/** Values of other types, such as `variant` and `json`, in the way of their serialization. */
function serialized(type: DataType): ValueCodec {
	const serialization = getSerialization(type);
	const format = formatSettingsFrom(new Settings());
	return {
		write: (value, output) => serialization.writeBinary(type.columnOf([value]), 0, output, format),
		read(input) {
			const builder = type.builder(1);
			serialization.readBinary(input, builder, format);
			return builder.finish().get(0);
		},
		compare: (a, b) => type.columnOf([a]).compare(0, type.columnOf([b]), 0, 1),
		equals: (a, b) => type.columnOf([a]).compare(0, type.columnOf([b]), 0, 1) === 0,
	};
}

const codecs = new WeakMap<DataType, ValueCodec>();

export function valueCodec(type: DataType): ValueCodec {
	let codec = codecs.get(type);
	if (!codec) codecs.set(type, (codec = make(type)));
	return codec;
}

export const stringCodec: ValueCodec = valueCodec(types.string);
