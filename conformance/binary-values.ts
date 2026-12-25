/** Reads the answers of Proton in the format RowBinary into columns, apart from the code that is to be tested. */
import type { Column, Value } from "../src/columns/index.ts";
import { JsonObjectValue, VariantValue } from "../src/columns/index.ts";
import { ByteReader } from "../src/common/bytes.ts";
import { decodeDataType } from "../src/serialization/binary-types.ts";
import {
	ArrayType,
	type DataType,
	DecimalType,
	FixedStringType,
	IntegerType,
	type JsonType,
	LowCardinalityType,
	MapType,
	NullableType,
	parseType,
	TupleType,
	VariantType,
} from "../src/types/index.ts";

function readWide(input: ByteReader, bytes: number, signed: boolean): bigint {
	let value = 0n;
	for (let shift = 0; shift < bytes * 8; shift += 64) value |= input.u64() << BigInt(shift);
	return signed ? BigInt.asIntN(bytes * 8, value) : value;
}

function readInteger(input: ByteReader, bytes: number, signed: boolean): Value {
	if (bytes >= 8) return readWide(input, bytes, signed);
	const value = bytes === 1 ? input.u8() : bytes === 2 ? input.u16() : input.u32();
	const spare = 32 - 8 * bytes;
	return signed ? (value << spare) >> spare : value;
}

const decimalBytes = { decimal32: 4, decimal64: 8, decimal128: 16, decimal256: 32 };

/** Reads one value of a type. */
export function readBinaryValue(type: DataType, input: ByteReader): Value {
	const readMany = (nested: DataType): Value[] => Array.from({ length: input.varUInt() }, () => readBinaryValue(nested, input));
	if (type instanceof IntegerType) return readInteger(input, type.bits / 8, type.signed);
	if (type instanceof DecimalType) return readInteger(input, decimalBytes[type.id], true);
	if (type instanceof NullableType) return input.u8() === 1 ? null : readBinaryValue(type.nested, input);
	if (type instanceof LowCardinalityType) return readBinaryValue(type.nested, input);
	if (type instanceof ArrayType) return readMany(type.nested);
	if (type instanceof MapType) return readMany(new TupleType([type.key, type.value]));
	if (type instanceof TupleType) return type.elements.map((element) => readBinaryValue(element, input));
	if (type instanceof FixedStringType) return input.text(type.width);
	if (type instanceof VariantType) {
		const index = input.u8();
		if (index === 255) return null;
		const variant = type.variants[index]!;
		return new VariantValue(variant.name, readBinaryValue(variant, input));
	}
	switch (type.id) {
		case "bool":
			return input.u8();
		case "float32":
			return input.f32();
		case "float64":
			return input.f64();
		case "date":
			return input.u16();
		case "date32":
		case "datetime":
		case "ipv4":
		case "enum8":
		case "enum16":
			return type.id.startsWith("enum")
				? readInteger(input, type.id === "enum8" ? 1 : 2, true)
				: readInteger(input, 4, type.id === "date32");
		case "datetime64":
		case "interval":
			return input.i64();
		case "string":
			return input.string();
		case "ipv6":
			return input.text(16);
		case "uuid": {
			const first = input.u64();
			return (input.u64() << 64n) | first;
		}
		case "nothing":
			return null;
		case "dynamic": {
			const inner = decodeDataType(input);
			return inner.id === "nothing" ? null : new VariantValue(inner.name, readBinaryValue(inner, input));
		}
		case "json": {
			const { typedPaths } = type as JsonType;
			const paths = Array.from({ length: input.varUInt() }, (): [string, Value] => {
				const path = input.string();
				return [path, readBinaryValue(typedPaths.get(path) ?? parseType("dynamic"), input)];
			});
			return new JsonObjectValue(new Map(paths));
		}
		default:
			throw new Error(`Cannot read ${type.name} from RowBinary`);
	}
}

export interface AnswerColumn {
	name: string;
	type: DataType;
	values: Value[];
	column: Column;
}

/** Reads an answer in the format `RowBinaryWithNamesAndTypes`. */
export function readAnswer(bytes: Uint8Array): AnswerColumn[] {
	const input = new ByteReader(bytes);
	const count = input.varUInt();
	const names = Array.from({ length: count }, () => input.string());
	const types = Array.from({ length: count }, () => parseType(input.string()));
	const values: Value[][] = types.map(() => []);
	while (!input.atEnd) for (const [i, type] of types.entries()) values[i]!.push(readBinaryValue(type, input));
	return types.map((type, i) => ({ name: names[i]!, type, values: values[i]!, column: type.columnOf(values[i]!) }));
}
