import {
	allocateVector,
	type Column,
	type ColumnBuilder,
	type ColumnVector,
	type ColumnWide,
	isVectorKind,
	type VectorArray,
	type VectorBuilder,
	type VectorKind,
	vectorWidth,
	ColumnVector as Vector,
	ColumnWide as Wide,
	type WideBuilder,
	type WideKind,
} from "../columns/index.ts";
import type { ByteReader, ByteWriter } from "../common/bytes.ts";
import type { DataType, FloatType, IntegerType } from "../types/index.ts";
import { PlainSerialization, readFixed } from "./base.ts";
import type { FormatSettings } from "./format-settings.ts";
import { readFloat, readFloatPrecisely, readInteger, readIntegerChecked, readIntegerQuick, type Whole } from "./read-number.ts";
import { endOfInput, takeByte, takeText } from "./read-text.ts";
import type { TextMode } from "./serialization.ts";
import { float32Text, float64Text, writeBigInteger, writeInteger, writeInteger64 } from "./write-text.ts";

export function appendWhole(output: ColumnBuilder, value: Whole, kind: VectorKind | WideKind): void {
	switch (kind) {
		case "u64":
		case "i64":
			if (typeof value === "number") (output as VectorBuilder).appendInteger(value);
			else output.append(value);
			break;
		case "u128":
		case "u256":
		case "i128":
		case "i256":
			output.append(typeof value === "number" ? BigInt(value) : value);
			break;
		default:
			output.append(typeof value === "number" ? value : Number(BigInt.asIntN(32, value)));
	}
}

/** Numbers and everything that is stored like them. */
export abstract class FixedWidthSerialization extends PlainSerialization {
	readonly kind: VectorKind | WideKind;
	readonly width: number;

	constructor(type: DataType, kind: VectorKind | WideKind) {
		super(type);
		this.kind = kind;
		this.width = vectorWidth[kind];
	}

	protected writeRows(column: Column, start: number, end: number, output: ByteWriter): void {
		if (isVectorKind(this.kind)) output.raw((column as ColumnVector).data.subarray(start, end));
		else {
			const { data, words } = column as ColumnWide;
			output.raw(data.subarray(start * words, end * words));
		}
	}

	protected readRows(rows: number, input: ByteReader): Column {
		const buffer = readFixed(input, rows, this.width);
		if (!isVectorKind(this.kind)) return new Wide(this.kind, new BigUint64Array(buffer));
		const make = allocateVector(this.kind, 0).constructor as new (buffer: ArrayBuffer) => VectorArray;
		return new Vector(this.kind, new make(buffer));
	}

	writeBinary(column: Column, row: number, output: ByteWriter): void {
		const vector = column as ColumnVector;
		switch (this.kind) {
			case "u8":
			case "i8":
				output.u8(vector.data[row] as number);
				break;
			case "u16":
			case "i16":
				output.u16(vector.data[row] as number);
				break;
			case "u32":
			case "i32":
				output.u32(vector.data[row] as number);
				break;
			case "u64":
			case "i64":
				output.u32(vector.words[2 * row]!);
				output.u32(vector.words[2 * row + 1]!);
				break;
			case "f32":
				output.f32(vector.data[row] as number);
				break;
			case "f64":
				output.f64(vector.data[row] as number);
				break;
			default: {
				const { data, words } = column as ColumnWide;
				for (let i = row * words; i < (row + 1) * words; i++) output.u64(data[i]!);
			}
		}
	}

	readBinary(input: ByteReader, output: ColumnBuilder): void {
		switch (this.kind) {
			case "u8":
			case "i8":
				input.need(1);
				output.append(input.u8());
				break;
			case "u16":
			case "i16":
				output.append(input.u16());
				break;
			case "u32":
			case "i32":
				output.append(input.u32());
				break;
			case "u64":
			case "i64": {
				input.need(8);
				const low = input.i32();
				(output as VectorBuilder).appendWords(low, input.i32());
				break;
			}
			case "f32":
				output.append(input.f32());
				break;
			case "f64":
				output.append(input.f64());
				break;
			default: {
				input.need(this.width);
				let value = 0n;
				for (let shift = 0n; shift < this.width * 8; shift += 64n) value |= input.u64() << shift;
				(output as WideBuilder).append(value);
			}
		}
	}
}

/** Reads `true` or `false`, of which the first letter was seen. */
export function parseTrueOrFalse(input: ByteReader, strict: boolean): boolean | undefined {
	const isTrue = input.peek() === 116;
	return takeText(input, isTrue ? "true" : "false", strict) ? isTrue : undefined;
}

abstract class NumberSerialization extends FixedWidthSerialization {
	/** Reads a number the way of `readText`. */
	protected abstract parseNumber(input: ByteReader, output: ColumnBuilder, strict: boolean): boolean;
	protected abstract parsePlain(input: ByteReader, output: ColumnBuilder, settings: FormatSettings, strict: boolean): boolean;
	protected abstract appendNumber(output: ColumnBuilder, value: number): void;
	/** What null becomes in JSON. */
	protected readonly nullValue: number = 0;

	#parseJson(input: ByteReader, output: ColumnBuilder, settings: FormatSettings, strict: boolean): boolean {
		const hasQuote = input.peek() === 34;
		if (hasQuote) input.position++;
		if (!hasQuote && input.peek() === 110) {
			input.position++;
			if (!takeText(input, "ull", strict)) return false;
			this.appendNumber(output, this.nullValue);
			return true;
		}
		if (settings.json.readBoolsAsNumbers || this.width === 1) {
			if (input.atEnd) return strict ? endOfInput() : false;
			const first = input.peek();
			if (first === 116 || first === 102) {
				const value = parseTrueOrFalse(input, strict);
				if (value === undefined || (hasQuote && !takeByte(input, 34, strict))) return false;
				this.appendNumber(output, value ? 1 : 0);
				return true;
			}
		}
		if (!this.parseNumber(input, output, strict)) return false;
		return !hasQuote || this.#closeQuote(input, output, 34, strict);
	}

	#closeQuote(input: ByteReader, output: ColumnBuilder, quote: number, strict: boolean): boolean {
		if (input.peek() === quote) {
			input.position++;
			return true;
		}
		output.pop(1);
		return takeByte(input, quote, strict);
	}

	parse(mode: TextMode, input: ByteReader, output: ColumnBuilder, settings: FormatSettings, strict: boolean): boolean {
		switch (mode) {
			case "json":
				return this.#parseJson(input, output, settings, strict);
			case "csv": {
				if (input.atEnd) return strict ? endOfInput() : false;
				const quote = input.peek();
				if (quote !== 34 && quote !== 39) return this.parseNumber(input, output, strict);
				input.position++;
				return this.parseNumber(input, output, strict) && this.#closeQuote(input, output, quote, strict);
			}
			case "raw":
				return this.parseRaw(input, output, settings, strict);
			case "plain":
				return this.parsePlain(input, output, settings, strict) && this.finishWhole(input, output, settings, strict, "number");
			default:
				return this.parsePlain(input, output, settings, strict);
		}
	}
}

export class IntegerSerialization extends NumberSerialization {
	readonly #bits: number;
	readonly #signed: boolean;

	constructor(type: DataType & Pick<IntegerType, "kind">) {
		super(type, type.kind);
		this.#bits = this.width * 8;
		this.#signed = type.kind.startsWith("i");
	}

	writeText(mode: TextMode, column: Column, row: number, output: ByteWriter, settings: FormatSettings): void {
		if (this.#bits <= 32) {
			writeInteger(output, (column as ColumnVector).data[row] as number);
			return;
		}
		const quote = mode === "json" && settings.json.quoteIntegers;
		if (quote) output.u8(34);
		if (this.#bits === 64) {
			const { words } = column as ColumnVector;
			writeInteger64(output, words[2 * row]!, words[2 * row + 1]!, this.#signed);
		} else writeBigInteger(output, (column as ColumnWide).get(row));
		if (quote) output.u8(34);
	}

	protected appendNumber(output: ColumnBuilder, value: number): void {
		appendWhole(output, value, this.kind);
	}

	protected parseNumber(input: ByteReader, output: ColumnBuilder, strict: boolean): boolean {
		const checked = !strict && this.#bits <= 64;
		const value = checked ? readIntegerChecked(input, this.#bits, this.#signed) : readInteger(input, this.#signed, strict);
		if (value === undefined) return false;
		appendWhole(output, value, this.kind);
		return true;
	}

	protected parsePlain(input: ByteReader, output: ColumnBuilder, _settings: FormatSettings, strict: boolean): boolean {
		if (!strict || this.#bits > 64) return this.parseNumber(input, output, strict);
		appendWhole(output, readIntegerQuick(input, this.#signed), this.kind);
		return true;
	}
}

export class FloatSerialization extends NumberSerialization {
	readonly #single: boolean;
	protected override readonly nullValue: number = Number.NaN;

	constructor(type: FloatType) {
		super(type, type.kind);
		this.#single = type.kind === "f32";
	}

	writeText(mode: TextMode, column: Column, row: number, output: ByteWriter, settings: FormatSettings): void {
		const value = (column as ColumnVector).data[row] as number;
		const text = this.#single ? float32Text(value) : float64Text(value);
		if (mode !== "json") output.text(text);
		else if (Number.isFinite(value)) {
			const quote = !this.#single && settings.json.quoteFloats;
			if (quote) output.u8(34);
			output.text(text);
			if (quote) output.u8(34);
		} else if (!settings.json.quoteDenormals) output.text("null");
		else output.text(Number.isNaN(value) && isNegative(column as ColumnVector, row) ? '"-nan"' : `"${text}"`);
	}

	protected appendNumber(output: ColumnBuilder, value: number): void {
		output.append(value);
	}

	protected parseNumber(input: ByteReader, output: ColumnBuilder, strict: boolean): boolean {
		const value = readFloat(input, this.#single, strict);
		if (value === undefined) return false;
		output.append(value);
		return true;
	}

	protected parsePlain(input: ByteReader, output: ColumnBuilder, settings: FormatSettings, strict: boolean): boolean {
		if (!settings.preciseFloatParsing) return this.parseNumber(input, output, strict);
		const value = readFloatPrecisely(input, this.#single, strict);
		if (value === undefined) return false;
		output.append(value);
		return true;
	}
}

/** Reads the sign bit, which NaN has, too. */
function isNegative(column: ColumnVector, row: number): boolean {
	const { data } = column;
	const bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
	return bytes[(row + 1) * data.BYTES_PER_ELEMENT - 1]! > 127;
}
