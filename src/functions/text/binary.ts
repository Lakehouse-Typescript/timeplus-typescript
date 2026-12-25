/** Bytes as digits and back: `hex`, `unhex`, `bin`, `unbin`. */
import { type Column, ColumnString, type ColumnVector, ColumnWide, StringBuilder } from "../../columns/index.ts";
import { stringToBytes } from "../../common/bstr.ts";
import { DbError } from "../../common/errors.ts";
import { type DataType, isDecimal, isFloat, isInteger, isStringOrFixedString, types } from "../../types/index.ts";
import { valuesToText } from "../core/convert-text.ts";
import { dataOf, register } from "../core/define.ts";
import { type FunctionDefinition, illegalType } from "../function.ts";
import { textsOf } from "./texts.ts";

const otherTypes = new Set(["bool", "date", "datetime", "datetime64", "uuid", "ipv4", "ipv6", "aggregate_function"]);
/** Types that pass the check of types but fail when the function runs. */
const withoutBytes = new Set(["datetime64", "ipv4", "ipv6", "decimal256"]);
const hasBytes = (type: DataType) =>
	isStringOrFixedString(type) || isInteger(type) || isFloat(type) || isDecimal(type) || otherTypes.has(type.id);

/** The memory of a column of numbers, and how many bytes each has. */
function memoryOf(column: Column): { bytes: Uint8Array; width: number } {
	const { data } = column as ColumnVector | ColumnWide;
	const width = column instanceof ColumnWide ? column.words * 8 : data.BYTES_PER_ELEMENT;
	return { bytes: new Uint8Array(data.buffer, data.byteOffset, data.byteLength), width };
}

/** Writes the digits of a byte. */
type WriteByte = (byte: number, target: Uint8Array, at: number) => void;

function encodeFunction(name: string, digitsPerByte: number, write: WriteByte): FunctionDefinition {
	const digits = new Uint8Array(256 * digitsPerByte);
	for (let byte = 0; byte < 256; byte++) write(byte, digits, byte * digitsPerByte);

	const put = (byte: number, target: Uint8Array, at: number): number => {
		const from = byte * digitsPerByte;
		for (let k = 0; k < digitsPerByte; k++) target[at + k] = digits[from + k]!;
		return at + digitsPerByte;
	};

	const encodeTexts = (column: Column, rows: number): ColumnString => {
		const { chars, offsets, step } = textsOf(column);
		const builder = new StringBuilder(rows, digitsPerByte * (offsets[offsets.length - 1]! - offsets[0]!));
		for (let row = 0; row < rows; row++) {
			const end = offsets[row * step + 1]!;
			let at = builder.reserve(digitsPerByte * (end - offsets[row * step]!));
			for (let i = offsets[row * step]!; i < end; i++) at = put(chars[i]!, builder.chars, at);
			builder.commit(at);
		}
		return builder.finish();
	};

	/** The bytes of numbers from the highest to the lowest, without those at the start that are zero. */
	const encodeWhole = (column: Column, rows: number): ColumnString => {
		const { bytes, width } = memoryOf(column);
		const builder = new StringBuilder(rows, rows * digitsPerByte);
		for (let row = 0; row < rows; row++) {
			let i = (row + 1) * width - 1;
			const last = row * width;
			while (i > last && bytes[i] === 0) i--;
			let at = builder.reserve(digitsPerByte * (i - last + 1));
			for (; i >= last; i--) at = put(bytes[i]!, builder.chars, at);
			builder.commit(at);
		}
		return builder.finish();
	};

	/** The bytes as they stand in memory, or, for uuid, in the order of its text: each half from the highest to the lowest. */
	const encodeMemory = (column: Column, rows: number, swap = 0): ColumnString => {
		const { bytes, width } = memoryOf(column);
		const target = new Uint8Array(rows * width * digitsPerByte);
		let at = 0;
		for (let i = 0; i < rows * width; i++) at = put(bytes[i ^ swap]!, target, at);
		return new ColumnString(
			Uint32Array.from({ length: rows + 1 }, (_, row) => row * width * digitsPerByte),
			target,
		);
	};

	const definition: FunctionDefinition = {
		name,
		arity: 1,
		injective: true,
		dynamicResult: types.string,
		returnType([arg]) {
			if (!hasBytes(arg!.type)) illegalType(definition, arg!.type);
			return types.string;
		},
		execute([arg], _resultType, rows) {
			const { type, column } = arg!;
			const data = dataOf(column);
			if (isStringOrFixedString(type)) return encodeTexts(column, rows);
			if (type.id === "aggregate_function") return encodeTexts(valuesToText(data, type, rows), rows);
			if (type.id === "uuid") return encodeMemory(data, rows, 7);
			if (withoutBytes.has(type.id)) throw new DbError("ILLEGAL_COLUMN", `Illegal column ${type.id} of argument of function ${name}`);
			if (isFloat(type) || isDecimal(type)) return encodeMemory(data, rows);
			return encodeWhole(data, rows);
		},
	};
	return definition;
}

const decodeFunction = (
	name: string,
	digitsPerByte: number,
	decode: (chars: Uint8Array, start: number, end: number, target: Uint8Array, at: number) => number,
) => {
	const definition: FunctionDefinition = {
		name,
		arity: 1,
		injective: true,
		dynamicResult: types.string,
		returnType([arg]) {
			if (!isStringOrFixedString(arg!.type)) illegalType(definition, arg!.type);
			return types.string;
		},
		execute([arg], _resultType, rows) {
			const { chars, offsets, step } = textsOf(arg!.column);
			const builder = new StringBuilder(rows, Math.ceil((offsets[offsets.length - 1]! - offsets[0]!) / digitsPerByte));
			for (let row = 0; row < rows; row++) {
				const start = offsets[row * step]!;
				const end = offsets[row * step + 1]!;
				const at = builder.reserve(Math.ceil((end - start) / digitsPerByte));
				builder.commit(decode(chars, start, end, builder.chars, at));
			}
			return builder.finish();
		},
	};
	return definition;
};

const hexDigits = stringToBytes("0123456789ABCDEF");
/** The values of hexadecimal digits by their codes, 255 for other bytes. */
export const hexValues = new Uint8Array(256).fill(255);
for (const [value, digit] of hexDigits.entries()) {
	hexValues[digit] = value;
	hexValues[digit | 0x20] = value;
}

function unhex(chars: Uint8Array, start: number, end: number, target: Uint8Array, at: number): number {
	let i = start;
	if ((end - start) & 1) target[at++] = hexValues[chars[i++]!]!;
	for (; i < end; i += 2) target[at++] = hexValues[chars[i]!]! * 16 + hexValues[chars[i + 1]!]!;
	return at;
}

function unbin(chars: Uint8Array, start: number, end: number, target: Uint8Array, at: number): number {
	let i = start;
	const first = start + ((end - start) & 7);
	let byte = 0;
	for (; i < first; i++) byte = (byte << 1) | (chars[i] === 48 ? 0 : 1);
	if (start < end && (byte !== 0 || first === end)) target[at++] = byte;
	while (i < end) {
		byte = 0;
		for (let k = 0; k < 8; k++) byte = (byte << 1) | (chars[i++] === 48 ? 0 : 1);
		target[at++] = byte;
	}
	return at;
}

register(
	encodeFunction("hex", 2, (byte, target, at) => {
		target[at] = hexDigits[byte >> 4]!;
		target[at + 1] = hexDigits[byte & 15]!;
	}),
	encodeFunction("bin", 8, (byte, target, at) => {
		for (let bit = 0; bit < 8; bit++) target[at + bit] = 48 + ((byte >> (7 - bit)) & 1);
	}),
	decodeFunction("unhex", 2, unhex),
	decodeFunction("unbin", 8, unbin),
);
