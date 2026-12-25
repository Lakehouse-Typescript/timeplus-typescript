import {
	type Column,
	ColumnArray,
	type ColumnFixedString,
	ColumnNullable,
	ColumnString,
	ColumnTuple,
	ColumnVector,
	type VectorKind,
} from "../../columns/index.ts";
import { decodeUtf8 } from "../../common/bstr.ts";
import { DbError } from "../../common/errors.ts";
import type { FunctionContext } from "../../functions/function.ts";
import { castColumn } from "../../interpreter/cast.ts";
import {
	type ArrayType,
	type DataType,
	DateTime64Type,
	type FixedStringType,
	getServerTimeZone,
	type NullableType,
	type TupleType,
} from "../../types/index.ts";
import type { Shape, Wire } from "../wire.ts";

/** Between columns and what the kernel of JavaScript functions takes and gives. */

const integers: ReadonlySet<string> = new Set(["uint8", "uint16", "uint32", "uint64", "int8", "int16", "int32", "int64"]);
/** A number that JavaScript has too, if only with less precision. */
export const isNumber = ({ id }: DataType): boolean => integers.has(id) || id === "float32" || id === "float64";

/** Offsets that start with 0, and the part of the data that they are for. */
function fromZero(offsets: Uint32Array): { offsets: Uint32Array; start: number; end: number } {
	const start = offsets[0]!;
	const end = offsets[offsets.length - 1]!;
	return { offsets: start === 0 ? offsets : offsets.map((offset) => offset - start), start, end };
}

function fixedStrings({ chars, width, size }: ColumnFixedString): Wire {
	return { kind: "text", offsets: Uint32Array.from({ length: size + 1 }, (_, row) => row * width), chars };
}

/** A column that is neither constant nor of low cardinality. */
export function toJavaScript(column: Column, type: DataType, context: FunctionContext): Wire {
	if (isNumber(type)) {
		const { data } = column as ColumnVector;
		return {
			kind: "number",
			data: data instanceof BigInt64Array || data instanceof BigUint64Array ? Float64Array.from(data, Number) : data,
		};
	}
	switch (type.id) {
		case "bool":
			return { kind: "bool", data: (column as ColumnVector).data as Uint8Array };
		case "string": {
			const { chars, offsets: given } = column as ColumnString;
			const { offsets, start, end } = fromZero(given);
			return { kind: "text", offsets, chars: chars.subarray(start, end) };
		}
		case "fixed_string":
			return fixedStrings(column as ColumnFixedString);
		case "date":
		case "date32":
		case "datetime": {
			const times = castColumn(column, type, new DateTime64Type(3, getServerTimeZone()), context) as ColumnVector;
			return { kind: "date", data: Float64Array.from(times.data as BigInt64Array, Number) };
		}
		case "datetime64": {
			const { scale } = type as DateTime64Type;
			const up = 10n ** BigInt(Math.max(3 - scale, 0));
			const down = 10n ** BigInt(Math.max(scale - 3, 0));
			const { data } = column as ColumnVector;
			return { kind: "date", data: Float64Array.from(data as BigInt64Array, (time) => Number((time * up) / down)) };
		}
		case "array": {
			const { offsets: given, data } = column as ColumnArray;
			const { offsets, start, end } = fromZero(given);
			return { kind: "array", offsets, data: toJavaScript(data.slice(start, end), (type as ArrayType).nested, context) };
		}
		case "nullable": {
			const { nested, nulls } = column as ColumnNullable;
			return { kind: "nullable", nulls, data: toJavaScript(nested, (type as NullableType).nested, context) };
		}
	}
	throw new DbError("NOT_IMPLEMENTED", `JavaScript UDF does not support data type: ${type.name}`);
}

const dateNames: Readonly<Record<string, string>> = { date: "Date", date32: "Date32", datetime: "DateTime", datetime64: "DateTime64" };

/** How the values of a result are read. */
export function shapeOf(type: DataType): Shape {
	if (isNumber(type) || type.id === "bool") return { kind: "number", as: type.createColumn().kind as VectorKind };
	switch (type.id) {
		case "string":
		case "fixed_string":
			return { kind: "text" };
		case "date":
		case "date32":
		case "datetime":
		case "datetime64":
			return { kind: "date", name: dateNames[type.id]! };
		case "array":
			return { kind: "array", of: shapeOf((type as ArrayType).nested) };
		case "nullable":
			return { kind: "nullable", of: shapeOf((type as NullableType).nested) };
		case "tuple": {
			const { names, elements } = type as TupleType;
			return { kind: "tuple", names: names.map(decodeUtf8), of: elements.map(shapeOf) };
		}
	}
	return { kind: "none" };
}

/** Milliseconds as a 64-bit integer; what does not fit becomes the least one. */
function toInteger(value: number): bigint {
	return Math.abs(value) < 2 ** 63 ? BigInt(Math.trunc(value)) : -(2n ** 63n);
}

/** Days count from the seconds as well, and those have 32 bits. */
function secondsOf(value: number): number {
	return Math.abs(value) < 2 ** 53 ? Math.trunc(Math.trunc(value) / 1000) >>> 0 : Number(BigInt.asUintN(32, toInteger(value) / 1000n));
}

function datesOf(data: Float64Array, type: DataType): Column {
	switch (type.id) {
		case "datetime":
			return new ColumnVector("u32", Uint32Array.from(data, secondsOf));
		case "date":
			return new ColumnVector(
				"u16",
				Uint16Array.from(data, (value) => secondsOf(value) / 86_400),
			);
		case "date32":
			return new ColumnVector(
				"i32",
				Int32Array.from(data, (value) => secondsOf(value) / 86_400),
			);
	}
	const { scale } = type as DateTime64Type;
	const up = 10n ** BigInt(Math.max(scale - 3, 0));
	const down = 10n ** BigInt(Math.max(3 - scale, 0));
	const times = BigInt64Array.from(data, (value) => {
		const time = (toInteger(value) / down) * up;
		if (BigInt.asIntN(64, time) !== time) throw new DbError("DECIMAL_OVERFLOW", "Decimal math overflow");
		return time;
	});
	return new ColumnVector("i64", times);
}

function sizeOf(column: Wire): number {
	if (column.kind === "tuple" || column.kind === "none") return column.size;
	if (column.kind === "nullable") return column.nulls.length;
	return column.kind === "text" || column.kind === "array" ? column.offsets.length - 1 : column.data.length;
}

/** The column of a result. */
export function fromJavaScript(column: Wire, type: DataType): Column {
	switch (column.kind) {
		case "number": {
			const { data } = column;
			const kind = type.createColumn().kind as VectorKind;
			return new ColumnVector(kind, kind === "u64" ? new BigUint64Array(data.buffer, data.byteOffset, data.length) : data);
		}
		case "bool":
			return new ColumnVector("u8", column.data);
		case "date":
			return datesOf(column.data, type);
		case "text": {
			const strings = new ColumnString(column.offsets, column.chars);
			return type.id === "fixed_string" ? padded(strings, type as FixedStringType) : strings;
		}
		case "array":
			return new ColumnArray(column.offsets, fromJavaScript(column.data, (type as ArrayType).nested));
		case "nullable":
			return new ColumnNullable(fromJavaScript(column.data, (type as NullableType).nested), column.nulls);
		case "tuple":
			return new ColumnTuple(
				column.elements.map((element, i) => fromJavaScript(element, (type as TupleType).elements[i]!)),
				column.size,
			);
		case "none":
			return type.defaults(sizeOf(column));
	}
}

function padded(strings: ColumnString, type: FixedStringType): Column {
	const builder = type.builder(strings.size);
	for (let row = 0; row < strings.size; row++) {
		const text = strings.get(row);
		if (text.length > type.width) throw new DbError("TOO_LARGE_STRING_SIZE", `Too large string '${text}' for fixed_string column`);
		builder.append(text);
	}
	return builder.finish();
}
