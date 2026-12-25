import { type Column, ColumnArray, ColumnLowCardinality, ColumnNullable, ColumnString, ColumnVector } from "../columns/index.ts";
import { stringToBytes } from "../common/bstr.ts";
import type { ByteWriter } from "../common/bytes.ts";
import { writeDateText, writeDateTime64Words, writeDateTimeText } from "../common/date-text.ts";
import { TimeZone } from "../common/time-zone.ts";
import type { ArrayType, DataType, DateTime64Type, DateTimeType, DecimalType, LowCardinalityType, NullableType } from "../types/index.ts";
import { quoteOf } from "./base.ts";
import {
	array,
	bool,
	bytes1,
	bytes2,
	bytes4,
	bytes8,
	day,
	day32,
	decimal32,
	decimal64,
	float32,
	float64,
	signed32,
	signed64,
	slow,
	small,
	string,
	time,
	time64,
	unsigned32,
	unsigned64,
} from "./cell-ways.ts";
import type { FormatSettings } from "./format-settings.ts";
import { nullText } from "./nullable.ts";
import type { Serialization, TextMode } from "./serialization.ts";
import { checkStringSize, writeStringText } from "./simple.ts";
import { float32Text, writeDecimal64, writeFloat64, writeInteger, writeInteger64 } from "./write-text.ts";

/** What formats that write one value after the other need of a serialization. */
export type CellSerialization = Pick<Serialization, "type" | "writeText" | "writeBinary" | "writeJsonPretty">;

type Integers = Int32Array | Uint32Array;
type SmallIntegers = Int8Array | Uint8Array | Int16Array | Uint16Array;

/** What a {@link CellWriter} finds out about a column. Which of the values are there depends on the way. */
export interface CellSource {
	readonly way: number;
	readonly quote: number;
	readonly nullText: Uint8Array;
	readonly indexes: Uint32Array | undefined;
	readonly nulls: Uint8Array | undefined;
	readonly integers: Integers;
	readonly small: SmallIntegers;
	readonly floats: Float64Array | Float32Array;
	readonly chars: Uint8Array;
	readonly offsets: Uint32Array;
	readonly zone: TimeZone;
	readonly scale: number;
	readonly trueText: Uint8Array;
	readonly falseText: Uint8Array;
}

const noBytes = new Uint8Array(0);
const noWords = new Int32Array(0);
const noFloats = new Float64Array(0);
const noIndexes = new Uint32Array(0);
const trueText = stringToBytes("true");
const falseText = stringToBytes("false");
const utc = TimeZone.get("UTC");

/**
 * Writes values of one type to rows of different types. To ask the serialization of each value is slow then, since the JavaScript engine
 * cannot foresee which one comes next. So this looks at a column once, and then goes by the number of the way that it has found.
 */
export class CellWriter implements CellSerialization {
	readonly type: DataType;
	readonly #serialization: Serialization;
	/** Finds how to write the elements of arrays. */
	readonly #writerOf: (type: DataType) => CellWriter;
	#column: Column | undefined;
	#mode: TextMode | "binary" = "plain";
	#settings: FormatSettings | undefined;

	#way = slow;
	/** Stands before and behind a value, or 0. */
	#quote = 0;
	#nullText: Uint8Array = noBytes;
	/** For low cardinality: where in the dictionary the value of each row is. */
	#indexes: Uint32Array | undefined;
	#nulls: Uint8Array | undefined;
	#integers: Integers = noWords;
	#small: SmallIntegers = noBytes;
	#floats: Float64Array | Float32Array = noFloats;
	/** Those of strings. */
	#chars: Uint8Array = noBytes;
	/** Those of strings and arrays. */
	#offsets: Uint32Array = noIndexes;
	#elements: CellWriter | undefined;
	#data: Column | undefined;
	#elementMode: TextMode = "quoted";
	#zone: TimeZone = utc;
	#scale = 0;
	#trueText: Uint8Array = trueText;
	#falseText: Uint8Array = falseText;

	constructor(serialization: Serialization, writerOf: (type: DataType) => CellWriter) {
		this.type = serialization.type;
		this.#serialization = serialization;
		this.#writerOf = writerOf;
	}

	/** Gives the column in which the values themselves are, without nulls and dictionary, and its type. */
	#unwrap(column: Column): [Column, DataType] {
		let inner = column;
		let { type } = this;
		this.#indexes = undefined;
		this.#nulls = undefined;
		if (inner instanceof ColumnLowCardinality) {
			this.#indexes = inner.indexes;
			inner = inner.dictionary;
			type = (type as LowCardinalityType).nested;
		}
		if (inner instanceof ColumnNullable) {
			this.#nulls = inner.nulls;
			inner = inner.nested;
			type = (type as NullableType).nested;
		}
		return [inner, type];
	}

	#prepare(mode: TextMode | "binary", column: Column, settings: FormatSettings): void {
		this.#column = column;
		this.#mode = mode;
		this.#settings = settings;
		this.#quote = 0;
		const [inner, type] = this.#unwrap(column);
		if (mode === "binary") this.#way = this.#binaryWay(inner, type);
		else {
			this.#nullText = stringToBytes(nullText(mode, settings));
			this.#way = this.#textWay(mode, inner, type, settings);
		}
	}

	#binaryWay(column: Column, type: DataType): number {
		if (column instanceof ColumnString && type.id === "string") {
			this.#chars = column.chars;
			this.#offsets = column.offsets;
			return string;
		}
		if (column instanceof ColumnArray && type.id === "array") return this.#arrayWay(column, type as ArrayType);
		if (!(column instanceof ColumnVector) || type.id === "nothing") return slow;
		const { data } = column;
		const { BYTES_PER_ELEMENT: width, buffer, byteOffset, length } = data;
		if (width <= 2) this.#small = data as SmallIntegers;
		else this.#integers = new Int32Array(buffer, byteOffset, (length * width) / 4);
		return width === 1 ? bytes1 : width === 2 ? bytes2 : width === 4 ? bytes4 : bytes8;
	}

	#arrayWay({ offsets, data }: ColumnArray, { nested }: ArrayType): number {
		this.#offsets = offsets;
		this.#data = data;
		this.#elements ??= this.#writerOf(nested);
		return array;
	}

	#textWay(mode: TextMode, column: Column, type: DataType, settings: FormatSettings): number {
		const isJson = mode === "json";
		if (column instanceof ColumnString && type.id === "string") {
			this.#chars = column.chars;
			this.#offsets = column.offsets;
			return string;
		}
		if (column instanceof ColumnArray && type.id === "array" && mode !== "csv" && mode !== "xml") {
			this.#elementMode = isJson ? "json" : "quoted";
			return this.#arrayWay(column, type as ArrayType);
		}
		if (!(column instanceof ColumnVector)) return slow;
		const { data } = column;
		const quoteIf = (isQuoted: boolean): void => {
			if (isJson && isQuoted) this.#quote = 34;
		};
		switch (type.id) {
			case "int8":
			case "int16":
			case "uint8":
			case "uint16":
				this.#small = data as SmallIntegers;
				return small;
			case "int32":
			case "uint32":
				this.#integers = data as Integers;
				return type.id === "int32" ? signed32 : unsigned32;
			case "int64":
			case "uint64":
				quoteIf(settings.json.quoteIntegers);
				this.#integers = column.words;
				return type.id === "int64" ? signed64 : unsigned64;
			case "float64":
				quoteIf(settings.json.quoteFloats);
				this.#floats = data as Float64Array;
				return float64;
			case "float32":
				this.#floats = data as Float32Array;
				return float32;
			case "bool": {
				const isWord = isJson || mode === "quoted" || mode === "xml";
				this.#small = data as Uint8Array;
				this.#trueText = isWord ? trueText : stringToBytes(settings.boolTrue);
				this.#falseText = isWord ? falseText : stringToBytes(settings.boolFalse);
				return bool;
			}
			case "date":
				this.#quote = quoteOf(mode);
				this.#small = data as Uint16Array;
				return day;
			case "date32":
				this.#quote = quoteOf(mode);
				this.#integers = data as Int32Array;
				return day32;
			case "datetime":
				if (settings.dateTimeOutput !== "simple") return slow;
				this.#quote = quoteOf(mode);
				this.#integers = data as Uint32Array;
				this.#zone = TimeZone.get((type as DateTimeType).timeZone);
				return time;
			case "datetime64":
				if (settings.dateTimeOutput !== "simple") return slow;
				this.#quote = quoteOf(mode);
				this.#integers = column.words;
				this.#zone = TimeZone.get((type as DateTime64Type).timeZone);
				this.#scale = (type as DateTime64Type).scale;
				return time64;
			case "decimal32":
			case "decimal64":
				quoteIf(settings.json.quoteDecimals);
				this.#integers = type.id === "decimal32" ? (data as Int32Array) : column.words;
				this.#scale = (type as DecimalType).scale;
				return type.id === "decimal32" ? decimal32 : decimal64;
			default:
				return slow;
		}
	}

	/** For whoever writes the texts of many rows at once. */
	sourceOf(mode: TextMode, column: Column, settings: FormatSettings): CellSource {
		this.#prepare(mode, column, settings);
		return {
			way: this.#way,
			quote: this.#quote,
			nullText: this.#nullText,
			indexes: this.#indexes,
			nulls: this.#nulls,
			integers: this.#integers,
			small: this.#small,
			floats: this.#floats,
			chars: this.#chars,
			offsets: this.#offsets,
			zone: this.#zone,
			scale: this.#scale,
			trueText: this.#trueText,
			falseText: this.#falseText,
		};
	}

	writeText(mode: TextMode, column: Column, row: number, output: ByteWriter, settings: FormatSettings): void {
		if (column !== this.#column || mode !== this.#mode || settings !== this.#settings) this.#prepare(mode, column, settings);
		if (this.#way === slow) {
			this.#serialization.writeText(mode, column, row, output, settings);
			return;
		}
		const at = this.#indexes === undefined ? row : this.#indexes[row]!;
		if (this.#nulls !== undefined && this.#nulls[at] !== 0) {
			output.append(this.#nullText);
			return;
		}
		if (this.#quote !== 0) output.u8(this.#quote);
		switch (this.#way) {
			case signed64:
				writeInteger64(output, this.#integers[2 * at]!, this.#integers[2 * at + 1]!, true);
				break;
			case unsigned64:
				writeInteger64(output, this.#integers[2 * at]!, this.#integers[2 * at + 1]!, false);
				break;
			case signed32:
			case unsigned32:
				writeInteger(output, this.#integers[at]!);
				break;
			case small:
				writeInteger(output, this.#small[at]!);
				break;
			case float64:
			case float32: {
				const value = this.#floats[at]!;
				// JSON has no words for these.
				if (mode === "json" && !Number.isFinite(value)) {
					if (this.#quote !== 0) output.length--;
					this.#serialization.writeText(mode, column, row, output, settings);
					return;
				}
				if (this.#way === float64) writeFloat64(output, value);
				else output.text(float32Text(value));
				break;
			}
			case string:
				writeStringText(mode, output, settings, this.#chars, this.#offsets[at]!, this.#offsets[at + 1]!);
				break;
			case bool:
				output.append(this.#small[at] === 0 ? this.#falseText : this.#trueText);
				break;
			case day:
				writeDateText(output, this.#small[at]!);
				break;
			case day32:
				writeDateText(output, this.#integers[at]!);
				break;
			case time:
				writeDateTimeText(output, this.#integers[at]!, this.#zone);
				break;
			case time64:
				writeDateTime64Words(output, this.#integers[2 * at]!, this.#integers[2 * at + 1]!, this.#scale, this.#zone);
				break;
			case decimal32: {
				const value = this.#integers[at]!;
				writeDecimal64(output, value, value >> 31, this.#scale, settings.decimalTrailingZeros);
				break;
			}
			case decimal64:
				writeDecimal64(output, this.#integers[2 * at]!, this.#integers[2 * at + 1]!, this.#scale, settings.decimalTrailingZeros);
				break;
			case array: {
				const start = this.#offsets[at]!;
				const end = this.#offsets[at + 1]!;
				output.u8(91);
				for (let i = start; i < end; i++) {
					if (i > start) output.u8(44);
					this.#elements!.writeText(this.#elementMode, this.#data!, i, output, settings);
				}
				output.u8(93);
			}
		}
		if (this.#quote !== 0) output.u8(this.#quote);
	}

	writeBinary(column: Column, row: number, output: ByteWriter, settings: FormatSettings): void {
		if (column !== this.#column || this.#mode !== "binary" || settings !== this.#settings) this.#prepare("binary", column, settings);
		if (this.#way === slow) {
			this.#serialization.writeBinary(column, row, output, settings);
			return;
		}
		const at = this.#indexes === undefined ? row : this.#indexes[row]!;
		if (this.#nulls !== undefined) {
			const isNull = this.#nulls[at] !== 0;
			output.u8(isNull ? 1 : 0);
			if (isNull) return;
		}
		switch (this.#way) {
			case bytes1:
				output.u8(this.#small[at]!);
				break;
			case bytes2:
				output.u16(this.#small[at]!);
				break;
			case bytes4:
				output.i32(this.#integers[at]!);
				break;
			case bytes8:
				output.words(this.#integers[2 * at]!, this.#integers[2 * at + 1]!);
				break;
			case string: {
				const start = this.#offsets[at]!;
				const end = this.#offsets[at + 1]!;
				checkStringSize(end - start, settings);
				output.varUInt(end - start);
				output.appendRange(this.#chars, start, end);
				break;
			}
			case array: {
				const start = this.#offsets[at]!;
				const end = this.#offsets[at + 1]!;
				output.varUInt(end - start);
				for (let i = start; i < end; i++) this.#elements!.writeBinary(this.#data!, i, output, settings);
			}
		}
	}

	writeJsonPretty(column: Column, row: number, output: ByteWriter, settings: FormatSettings, indent: number): void {
		if (column !== this.#column || this.#mode !== "json" || settings !== this.#settings) this.#prepare("json", column, settings);
		if (this.#way !== slow && this.#way !== array && this.#way !== bool) this.writeText("json", column, row, output, settings);
		else this.#serialization.writeJsonPretty(column, row, output, settings, indent);
	}
}
