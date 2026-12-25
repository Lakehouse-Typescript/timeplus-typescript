/** `reinterpret` and `reinterpret_as_…`: the bytes of a value in memory, lowest first, seen as another type. */
import {
	allocateVector,
	type Column,
	ColumnFixedString,
	ColumnString,
	ColumnVector,
	ColumnWide,
	isVectorKind,
	StringBuilder,
	type VectorKind,
	vectorWidth,
	type WideKind,
} from "../../columns/index.ts";
import { DbError } from "../../common/errors.ts";
import { type DataType, isArray, isDateTime64, isDecimal, parseType } from "../../types/index.ts";
import { register } from "../core/define.ts";
import { numberShape } from "../core/numbers.ts";
import type { FunctionDefinition } from "../function.ts";

const isNumeric = (type: DataType) =>
	numberShape(type) !== undefined || isDecimal(type) || isDateTime64(type) || ["date", "datetime", "uuid"].includes(type.id);

const hasFixedSize = (type: DataType) =>
	isNumeric(type) || ["date32", "enum8", "enum16", "interval", "fixed_string", "ipv4", "ipv6"].includes(type.id);

const isInOnePlace = (type: DataType) => hasFixedSize(type) || type.id === "string" || (isArray(type) && hasFixedSize(type.nested));

function fail(message: string): never {
	throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", message);
}

/** Throws if values of a type cannot be seen as another type. */
function check(from: DataType, to: DataType): void {
	const start = `Cannot reinterpret ${from.name} as`;
	if (to.id === "fixed_string") {
		if (!hasFixedSize(from)) fail(`${start} fixed_string because it is not fixed size and contiguous in memory`);
	} else if (to.id === "string") {
		if (!isInOnePlace(from)) fail(`${start} string because it is not contiguous in memory`);
	} else if (!isNumeric(to)) {
		fail(`${start} ${to.name} because only reinterpretation in string, fixed_string and numeric types is supported`);
	} else if (!isNumeric(from) && from.id !== "string" && from.id !== "fixed_string") {
		fail(`${start} ${to.name} because only numeric, string or fixed_string can be reinterpreted in numeric`);
	}
}

/** The bytes of all rows of a column whose values have one size. */
function bytesOf(column: Column): Uint8Array {
	if (column instanceof ColumnFixedString) return column.chars;
	const { data } = column as ColumnVector | ColumnWide;
	return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
}

/** Bytes of rows with one size, brought to another size: cut at the end, or filled up with zeros. */
function resize(bytes: Uint8Array, width: number, newWidth: number, rows: number, out: Uint8Array): void {
	if (width === newWidth) {
		out.set(bytes);
		return;
	}
	const count = Math.min(width, newWidth);
	for (let row = 0; row < rows; row++) {
		const [from, to] = [row * width, row * newWidth];
		for (let i = 0; i < count; i++) out[to + i] = bytes[from + i]!;
	}
}

function resizeTexts({ offsets, chars }: ColumnString, newWidth: number, rows: number, out: Uint8Array): void {
	for (let row = 0; row < rows; row++) {
		const from = offsets[row]!;
		const count = Math.min(offsets[row + 1]! - from, newWidth);
		for (let i = 0; i < count; i++) out[row * newWidth + i] = chars[from + i]!;
	}
}

/** Strings without the zeros at the end. */
function toTexts(bytes: Uint8Array, width: number, rows: number): Column {
	const builder = new StringBuilder(rows, bytes.length);
	for (let row = 0; row < rows; row++) {
		const from = row * width;
		let end = from + width;
		while (end > from && bytes[end - 1] === 0) end--;
		builder.appendBytes(bytes, from, end);
	}
	return builder.finish();
}

function reinterpret(source: Column, from: DataType, to: DataType, rows: number): Column {
	if (from.id === "interval" || isArray(from)) fail(`Cannot reinterpret ${from.name} as ${to.name}`);
	const column = source.full();
	if (from.id === to.id && to.id !== "fixed_string") return column;
	const width = rows === 0 || column instanceof ColumnString ? 0 : bytesOf(column).length / rows;
	const fill = (out: Uint8Array, newWidth: number) => {
		if (column instanceof ColumnString) resizeTexts(column, newWidth, rows, out);
		else resize(bytesOf(column), width, newWidth, rows, out);
	};
	if (to.id === "string") return toTexts(bytesOf(column), width, rows);
	const empty = to.createColumn();
	if (empty instanceof ColumnFixedString) {
		const chars = new Uint8Array(rows * empty.width);
		fill(chars, empty.width);
		return new ColumnFixedString(empty.width, chars);
	}
	const kind = empty.kind as VectorKind | WideKind;
	const size = vectorWidth[kind];
	const data = isVectorKind(kind) ? allocateVector(kind, rows) : new BigUint64Array((rows * size) / 8);
	fill(new Uint8Array(data.buffer), size);
	if (isVectorKind(kind)) return new ColumnVector(kind, data);
	return new ColumnWide(kind, data as BigUint64Array);
}

function reinterpretAs(name: string, target: (from: DataType) => DataType): FunctionDefinition {
	return {
		name: `reinterpret_as_${name}`,
		arity: 1,
		cheap: true,
		returnType([value]) {
			const to = target(value!.type);
			check(value!.type, to);
			return to;
		},
		execute: ([value], resultType, rows) => reinterpret(value!.column, value!.type, resultType, rows),
	};
}

/** `fixed_string` with the size of the values. */
function fixedStringFor(from: DataType): DataType {
	if (!hasFixedSize(from)) fail(`Cannot reinterpret ${from.name} as fixed_string because it is not fixed size and contiguous in memory`);
	const empty = from.createColumn();
	const size = empty instanceof ColumnFixedString ? empty.width : vectorWidth[empty.kind as VectorKind | WideKind];
	return parseType(`fixed_string(${size})`);
}

const sizes = [8, 16, 32, 64, 128, 256];
const targets = [
	...sizes.flatMap((bits) => [`uint${bits}`, `int${bits}`]),
	...["float32", "float64", "date", "datetime", "uuid", "string"],
];

register(
	{
		name: "reinterpret",
		arity: 2,
		cheap: true,
		returnType([value, wanted]) {
			if (!wanted!.constant || wanted!.type.id !== "string") {
				const text = "Second argument to reinterpret must be a constant string describing type.";
				fail(`${text} Instead there is non-constant column of type ${wanted!.type.name}`);
			}
			const to = parseType(wanted!.constant.get(0) as string);
			check(value!.type, to);
			return to;
		},
		execute: ([value], resultType, rows) => reinterpret(value!.column, value!.type, resultType, rows),
	},
	...targets.map((name) => reinterpretAs(name, () => parseType(name))),
	reinterpretAs("fixed_string", fixedStringFor),
);
