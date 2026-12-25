import type {
	Column,
	ColumnArray,
	ColumnFixedString,
	ColumnMap,
	ColumnNullable,
	ColumnString,
	ColumnTuple,
	ColumnVector,
	ColumnWide,
} from "../../columns/index.ts";
import type { ByteWriter } from "../../common/bytes.ts";
import { DbError } from "../../common/errors.ts";
import type { ArrayType, DataType, DateTime64Type, DecimalType, MapType, NullableType, TupleType } from "../../types/index.ts";
import type { OrcCodec } from "./blocks.ts";
import { BitEncoder, ByteEncoder, IntegerEncoder } from "./encoders.ts";
import type { OrcKind } from "./file.ts";
import {
	type ColumnStatistics,
	type OrcTypeMessage,
	type RowIndexEntry,
	rowIndexFields,
	type StreamInformation,
	type StreamKind,
	streamKinds,
} from "./messages.ts";
import { OutStream, packMessage } from "./out-stream.ts";
import {
	BinaryStatistics,
	BooleanStatistics,
	DateStatistics,
	DecimalStatistics,
	DoubleStatistics,
	IntegerStatistics,
	ListStatistics,
	Statistics,
	TextStatistics,
	TimeStatistics,
} from "./statistics.ts";
import { EPOCH } from "./stripe-reader.ts";

/** Something that turns values into the bytes of a stream. */
interface Encoder {
	readonly size: number;
	addPosition(positions: number[]): void;
	flush(output: ByteWriter): number;
}

export interface WriterOptions {
	readonly codec: OrcCodec;
	readonly stringAsString: boolean;
	/** Gives the numbers of the columns. */
	nextId(): number;
}

const bytesOf = ({ buffer, byteOffset, byteLength }: ArrayBufferView): Uint8Array =>
	new Uint8Array(buffer as ArrayBuffer, byteOffset, byteLength);

const wordsOf = ({ buffer, byteOffset, byteLength }: ArrayBufferView): Int32Array =>
	new Int32Array(buffer as ArrayBuffer, byteOffset, byteLength / 4);

/** Writes a column, or a part of one, from its number on. */
export abstract class ColumnWriter {
	readonly id: number;
	readonly kind: OrcKind;
	readonly children: readonly ColumnWriter[] = [];
	/** Numbers in runs of the second version are said to be the second kind of encoding. */
	readonly encoding: 0 | 2;
	protected readonly codec: OrcCodec;
	readonly #present: BitEncoder | undefined;
	/** Statistics of the rows since the last entry of the index, of the stripe and of the file. */
	readonly #recent: Statistics;
	readonly #ofStripe: Statistics;
	readonly #ofFile: Statistics;
	#entries: RowIndexEntry[] = [];
	#positions: number[] | undefined;
	protected nulls: Uint8Array | undefined;

	/** Nulls are never in columns without `isNullable`. */
	constructor(options: WriterOptions, kind: OrcKind, encoding: 0 | 2, isNullable: boolean, statistics: () => Statistics) {
		this.id = options.nextId();
		this.kind = kind;
		this.encoding = encoding;
		this.codec = options.codec;
		this.#present = isNullable ? new BitEncoder(new OutStream(options.codec)) : undefined;
		this.#recent = statistics();
		this.#ofStripe = statistics();
		this.#ofFile = statistics();
	}

	/** The streams of the values, in the order in which they are written. */
	protected readonly streams: readonly (readonly [StreamKind, Encoder])[] = [];

	/** The same in the order in which the index tells their places. */
	protected get positioned(): readonly (readonly [StreamKind, Encoder])[] {
		return this.streams;
	}

	/** Takes the column of the next block. */
	open(column: Column): void {
		this.nulls = this.#present && (column as ColumnNullable).nulls;
		this.openValues(this.#present ? (column as ColumnNullable).nested : column);
	}

	protected abstract openValues(column: Column): void;

	/** Adds rows of the block. */
	add(start: number, end: number): void {
		this.#positions ??= this.#newPositions();
		const { nulls } = this;
		const recent = this.#recent;
		let count = end - start;
		if (nulls) {
			this.#present!.addBits(nulls, start, end, undefined, 1);
			for (let i = start; i < end; i++) count -= nulls[i]!;
			if (count < end - start) recent.hasNull = true;
		}
		recent.count += count;
		this.addValues(start, end, recent);
	}

	/** Adds values with their statistics; the number of the values is known already. */
	protected abstract addValues(start: number, end: number, statistics: Statistics): void;

	#newPositions(): number[] {
		const positions: number[] = [];
		this.#present?.addPosition(positions);
		for (const [, encoder] of this.positioned) encoder.addPosition(positions);
		return positions;
	}

	/** Ends a part of the stripe that readers can go to. */
	addIndexEntry(): void {
		this.#entries.push({ positions: this.#positions ?? this.#newPositions(), statistics: this.#recent.message() });
		this.#mergeRecent();
		this.#positions = this.#newPositions();
		for (const child of this.children) child.addIndexEntry();
	}

	#mergeRecent(): void {
		this.#ofStripe.merge(this.#recent);
		this.#recent.reset();
	}

	/** The bytes that wait to be written, as far as they are counted. */
	get size(): number {
		let size = this.#present?.size ?? 0;
		for (const [, encoder] of this.streams) size += encoder.size;
		for (const child of this.children) size += child.size;
		return size;
	}

	/** Writes the index of this column and those in it. */
	writeIndex(output: ByteWriter, streams: StreamInformation[]): void {
		const length = packMessage(output, this.codec, { entry: this.#entries }, rowIndexFields);
		streams.push({ kind: streamKinds.rowIndex, column: this.id, length });
		this.#entries = [];
		for (const child of this.children) child.writeIndex(output, streams);
	}

	/** Writes the values of this column and those in it. */
	writeStreams(output: ByteWriter, streams: StreamInformation[]): void {
		const { id } = this;
		if (this.#present) streams.push({ kind: streamKinds.present, column: id, length: this.#present.flush(output) });
		for (const [kind, encoder] of this.streams) streams.push({ kind: streamKinds[kind], column: id, length: encoder.flush(output) });
		this.#positions = undefined;
		for (const child of this.children) child.writeStreams(output, streams);
	}

	/** This column and all in it, in the order of their numbers. */
	*all(): Generator<ColumnWriter> {
		yield this;
		for (const child of this.children) yield* child.all();
	}

	/** Gives the statistics of the stripe and adds them to those of the file. */
	endStripe(): ColumnStatistics {
		this.#mergeRecent();
		const message = this.#ofStripe.message();
		this.#ofFile.merge(this.#ofStripe);
		this.#ofStripe.reset();
		return message;
	}

	fileStatistics(): ColumnStatistics {
		return this.#ofFile.message();
	}

	/** What is said of the type. */
	type(): OrcTypeMessage {
		const subtypes = this.children.map(({ id }) => id);
		return { subtypes, maximumLength: 0, precision: 0, scale: 0 };
	}

	protected newStream(): OutStream {
		return new OutStream(this.codec);
	}
}

/** Booleans as bits. */
class BooleanWriter extends ColumnWriter {
	readonly #bits = new BitEncoder(this.newStream());
	protected override readonly streams = [["data", this.#bits]] as const;
	#data: Uint8Array = new Uint8Array();

	constructor(options: WriterOptions, isNullable: boolean) {
		super(options, "boolean", 0, isNullable, () => new BooleanStatistics());
	}

	protected openValues(column: Column): void {
		this.#data = (column as ColumnVector).data as Uint8Array;
	}

	protected addValues(start: number, end: number, statistics: Statistics): void {
		(statistics as BooleanStatistics).add(this.#data, start, end, this.nulls);
		this.#bits.addBits(this.#data, start, end, this.nulls);
	}
}

/** Integers of 8 bits. */
class ByteColumnWriter extends ColumnWriter {
	readonly #bytes = new ByteEncoder(this.newStream());
	protected override readonly streams = [["data", this.#bytes]] as const;
	#data: Uint8Array = new Uint8Array();
	#words: Int32Array = new Int32Array();

	constructor(options: WriterOptions, isNullable: boolean) {
		super(options, "byte", 0, isNullable, () => new IntegerStatistics());
	}

	protected openValues(column: Column): void {
		const { data } = column as ColumnVector;
		this.#data = bytesOf(data);
		// Readers see numbers with a sign.
		this.#words = Int32Array.from(new Int8Array(data.buffer, data.byteOffset, data.length));
	}

	protected addValues(start: number, end: number, statistics: Statistics): void {
		(statistics as IntegerStatistics).addWords(this.#words, start, end, this.nulls);
		this.#bytes.addBytes(this.#data, start, end, this.nulls);
	}
}

/** Integers of 16 to 64 bits, and days. */
class IntegerWriter extends ColumnWriter {
	readonly #integers = new IntegerEncoder(this.newStream(), true);
	protected override readonly streams = [["data", this.#integers]] as const;
	#words: Int32Array = new Int32Array();
	#hasSign = true;

	constructor(options: WriterOptions, kind: "short" | "int" | "long" | "date", isNullable: boolean) {
		super(options, kind, 2, isNullable, () => (kind === "date" ? new DateStatistics() : new IntegerStatistics()));
	}

	protected openValues(column: Column): void {
		const { data, kind } = column as ColumnVector;
		this.#words = kind === "i16" || kind === "u16" ? new Int32Array(data as Int16Array) : wordsOf(data);
		this.#hasSign = kind !== "u32";
	}

	protected addValues(start: number, end: number, statistics: Statistics): void {
		const words = this.#words;
		if (this.kind === "long") {
			(statistics as IntegerStatistics).addWide(words, start, end, this.nulls, 2);
			this.#integers.addPairs(words, start, end, this.nulls);
		} else {
			(statistics as IntegerStatistics).addWords(words, start, end, this.nulls, this.#hasSign);
			this.#integers.addWords(words, start, end, this.nulls, this.#hasSign);
		}
	}
}

/** Numbers with a fraction, as they are in memory. */
class FloatWriter extends ColumnWriter {
	readonly #stream = this.newStream();
	protected override readonly streams = [["data", this.#stream]] as const;
	#data: Float32Array | Float64Array = new Float64Array();

	constructor(options: WriterOptions, kind: "float" | "double", isNullable: boolean) {
		super(options, kind, 0, isNullable, () => new DoubleStatistics());
	}

	protected openValues(column: Column): void {
		this.#data = (column as ColumnVector).data as Float64Array;
	}

	protected addValues(start: number, end: number, statistics: Statistics): void {
		const data = this.#data;
		(statistics as DoubleStatistics).add(data, start, end, this.nulls);
		writeRows(this.#stream, bytesOf(data), data.BYTES_PER_ELEMENT, start, end, this.nulls);
	}
}

/** Adds the rows that are not null, each of `width` bytes. */
function writeRows(stream: OutStream, bytes: Uint8Array, width: number, start: number, end: number, nulls?: Uint8Array): void {
	if (!nulls) {
		stream.write(bytes, start * width, end * width);
		return;
	}
	for (let i = start; i < end; ) {
		if (nulls[i] === 1) {
			i++;
			continue;
		}
		const from = i;
		while (i < end && nulls[i] === 0) i++;
		stream.write(bytes, from * width, i * width);
	}
}

/** Texts, and all that ORC has no type for as bytes. */
class TextWriter extends ColumnWriter {
	readonly #stream = this.newStream();
	readonly #lengths = new IntegerEncoder(this.newStream(), false);
	protected override readonly streams = [
		["length", this.#lengths],
		["data", this.#stream],
	] as const;
	#chars: Uint8Array = new Uint8Array();
	#offsets: Uint32Array = new Uint32Array();

	constructor(options: WriterOptions, kind: "string" | "binary", isNullable: boolean) {
		super(options, kind, 2, isNullable, () => (kind === "string" ? new TextStatistics() : new BinaryStatistics()));
	}

	protected override get positioned(): readonly (readonly [StreamKind, Encoder])[] {
		return this.streams.toReversed();
	}

	protected openValues(column: Column): void {
		if ("offsets" in column) {
			({ chars: this.#chars, offsets: this.#offsets } = column as ColumnString);
			return;
		}
		this.#chars = "chars" in column ? (column as ColumnFixedString).chars : bytesOf((column as ColumnWide).data);
		const { size } = column;
		const width = size === 0 ? 0 : this.#chars.length / size;
		this.#offsets = Uint32Array.from({ length: size + 1 }, (_, i) => i * width);
	}

	protected addValues(start: number, end: number, statistics: Statistics): void {
		const { nulls } = this;
		const chars = this.#chars;
		const offsets = this.#offsets;
		let total = offsets[end]! - offsets[start]!;
		if (!nulls) this.#stream.write(chars, offsets[start]!, offsets[end]!);
		else {
			for (let i = start; i < end; i++) {
				if (nulls[i] === 0) this.#stream.write(chars, offsets[i]!, offsets[i + 1]!);
				else total -= offsets[i + 1]! - offsets[i]!;
			}
		}
		this.#lengths.addLengths(offsets, start, end, nulls);
		(statistics as BinaryStatistics).totalLength += total;
		if (this.kind === "string") (statistics as TextStatistics).add(chars, offsets, start, end, nulls);
	}
}

/** Times as seconds, and nanoseconds without the zeros at their end. */
class TimeWriter extends ColumnWriter {
	readonly #seconds = new IntegerEncoder(this.newStream(), true);
	readonly #nanos = new IntegerEncoder(this.newStream(), false);
	protected override readonly streams = [
		["data", this.#seconds],
		["secondary", this.#nanos],
	] as const;
	readonly #scale: number;
	#words: Int32Array = new Int32Array();

	constructor(options: WriterOptions, scale: number, isNullable: boolean) {
		super(options, "timestamp", 2, isNullable, () => new TimeStatistics());
		this.#scale = scale;
	}

	protected openValues(column: Column): void {
		this.#words = wordsOf((column as ColumnVector).data);
	}

	protected addValues(start: number, end: number, statistics: Statistics): void {
		const { nulls } = this;
		const words = this.#words;
		const isShort = this.#scale < 0;
		const factor = 10 ** Math.max(0, this.#scale);
		const nanosPerUnit = 1e9 / factor;
		const seconds = this.#seconds;
		const nanos = this.#nanos;
		for (let i = start; i < end; i++) {
			if (nulls?.[i] === 1) continue;
			let second: number;
			let nano = 0;
			if (isShort) second = words[i]! >>> 0;
			else {
				// The number is divided in parts that are exact.
				const low = words[2 * i]!;
				const high = words[2 * i + 1]!;
				const first = Math.floor(high / factor);
				const middle = (high - first * factor) * 65536 + (low >>> 16);
				const second_ = Math.floor(middle / factor);
				const last = (middle - second_ * factor) * 65536 + (low & 65535);
				const third = Math.floor(last / factor);
				second = first * 2 ** 32 + second_ * 65536 + third;
				nano = (last - third * factor) * nanosPerUnit;
			}
			const million = Math.floor(nano / 1e6);
			(statistics as TimeStatistics).addTime(second * 1000 + million, nano - million * 1e6);
			// Readers take the second off again.
			if (second < 0 && nano > 999_999) second++;
			second -= EPOCH;
			seconds.add(second | 0, Math.floor(second / 2 ** 32));
			let zeros = 0;
			if (nano !== 0 && nano % 100 === 0) {
				nano /= 100;
				zeros = 1;
				while (nano % 10 === 0 && zeros < 7) {
					nano /= 10;
					zeros++;
				}
			}
			nano = nano * 8 + zeros;
			nanos.add(nano | 0, nano >= 2 ** 32 ? 1 : 0);
		}
	}
}

/** Bytes of numbers on their way to a stream. */
const scratch = new Uint8Array(4096);
/** The most bytes that one number takes. */
const LONGEST = 19;

/** Decimals of up to 38 digits: whole numbers of any length, and their scales. */
class DecimalWriter extends ColumnWriter {
	readonly #stream = this.newStream();
	readonly #scales = new IntegerEncoder(this.newStream(), true);
	protected override readonly streams = [
		["data", this.#stream],
		["secondary", this.#scales],
	] as const;
	readonly #precision: number;
	readonly #scale: number;
	#words: Int32Array = new Int32Array();
	#width: 1 | 2 | 4 = 1;

	constructor(options: WriterOptions, { precision, scale }: DecimalType, isNullable: boolean) {
		super(options, "decimal", 2, isNullable, () => new DecimalStatistics(scale));
		this.#precision = precision;
		this.#scale = scale;
	}

	override type(): OrcTypeMessage {
		return { ...super.type(), precision: this.#precision, scale: this.#scale };
	}

	protected openValues(column: Column): void {
		const { data } = column as ColumnVector | ColumnWide;
		this.#words = wordsOf(data);
		this.#width = column.kind === "i32" ? 1 : column.kind === "i64" ? 2 : 4;
	}

	protected addValues(start: number, end: number, statistics: Statistics): void {
		const { nulls } = this;
		const words = this.#words;
		const width = this.#width;
		if (width === 1) (statistics as DecimalStatistics).addWords(words, start, end, nulls);
		else (statistics as DecimalStatistics).addWide(words, start, end, nulls, width);
		let at = 0;
		for (let i = start; i < end; i++) {
			if (nulls?.[i] === 1) continue;
			if (at > scratch.length - LONGEST) {
				this.#stream.write(scratch, 0, at);
				at = 0;
			}
			at =
				width === 4 ? putWide(words, 4 * i, at) : putNumber(words[width * i]!, words[width * i + width - 1]! >> (width === 1 ? 31 : 0), at);
			this.#scales.add(this.#scale, 0);
		}
		this.#stream.write(scratch, 0, at);
	}
}

/** Puts a number of 64 bits, with the sign as the lowest bit, 7 bits in a byte. */
function putNumber(low: number, high: number, at: number): number {
	const sign = high >> 31;
	high = ((high << 1) | (low >>> 31)) ^ sign;
	low = (low << 1) ^ sign;
	while (high !== 0 || low >>> 0 > 127) {
		scratch[at++] = (low & 127) | 128;
		low = (low >>> 7) | (high << 25);
		high >>>= 7;
	}
	scratch[at] = low;
	return at + 1;
}

/** The same for 128 bits. */
function putWide(words: Int32Array, place: number, at: number): number {
	const top = words[place + 3]!;
	const sign = top >> 31;
	if (words[place + 1]! >> 31 === sign && words[place + 2] === sign && top === sign) return putNumber(words[place]!, words[place + 1]!, at);
	let a = (words[place]! << 1) ^ sign;
	let b = ((words[place + 1]! << 1) | (words[place]! >>> 31)) ^ sign;
	let c = ((words[place + 2]! << 1) | (words[place + 1]! >>> 31)) ^ sign;
	let d = ((top << 1) | (words[place + 2]! >>> 31)) ^ sign;
	while ((b | c | d) !== 0 || a >>> 0 > 127) {
		scratch[at++] = (a & 127) | 128;
		a = (a >>> 7) | (b << 25);
		b = (b >>> 7) | (c << 25);
		c = (c >>> 7) | (d << 25);
		d >>>= 7;
	}
	scratch[at] = a;
	return at + 1;
}

/** Arrays, and maps as arrays of keys and values. */
class ListWriter extends ColumnWriter {
	override readonly children: readonly ColumnWriter[];
	readonly #lengths = new IntegerEncoder(this.newStream(), false);
	protected override readonly streams = [["length", this.#lengths]] as const;
	#offsets: Uint32Array = new Uint32Array();

	constructor(options: WriterOptions, kind: "list" | "map", elements: readonly DataType[]) {
		super(options, kind, 2, false, () => new ListStatistics());
		this.children = elements.map((type) => columnWriter(type, options));
	}

	protected openValues(column: Column): void {
		const { offsets, data } = this.kind === "map" ? (column as ColumnMap).nested : (column as ColumnArray);
		this.#offsets = offsets;
		if (this.kind === "map") for (const [i, child] of this.children.entries()) child.open((data as ColumnTuple).elements[i]!);
		else this.children[0]!.open(data);
	}

	protected addValues(start: number, end: number): void {
		const offsets = this.#offsets;
		this.#lengths.addLengths(offsets, start, end);
		for (const child of this.children) child.add(offsets[start]!, offsets[end]!);
	}
}

/** Tuples, and the table itself. */
export class StructWriter extends ColumnWriter {
	override readonly children: readonly ColumnWriter[];
	readonly #names: readonly string[];

	constructor(options: WriterOptions, elements: readonly DataType[], names: readonly string[]) {
		super(options, "struct", 0, false, () => new Statistics());
		this.children = elements.map((type) => columnWriter(type, options));
		this.#names = names;
	}

	override type(): OrcTypeMessage {
		return { ...super.type(), fieldNames: this.#names };
	}

	protected openValues(column: Column): void {
		this.openAll((column as ColumnTuple).elements);
	}

	openAll(columns: readonly Column[]): void {
		for (const [i, child] of this.children.entries()) child.open(columns[i]!);
	}

	protected addValues(start: number, end: number): void {
		for (const child of this.children) child.add(start, end);
	}
}

const simple: Readonly<Record<string, OrcKind>> = {
	bool: "boolean",
	uint8: "byte",
	int8: "byte",
	enum8: "byte",
	uint16: "short",
	int16: "short",
	enum16: "short",
	uint32: "int",
	int32: "int",
	ipv4: "int",
	uint64: "long",
	int64: "long",
	float32: "float",
	float64: "double",
	date: "date",
	date32: "date",
	int128: "binary",
	uint128: "binary",
	int256: "binary",
	uint256: "binary",
	decimal256: "binary",
	ipv6: "binary",
};

/** Makes the writer for a type, which has no `low_cardinality` in it. */
function columnWriter(type: DataType, options: WriterOptions, isNullable = false): ColumnWriter {
	switch (type.id) {
		case "nullable":
			return columnWriter((type as NullableType).nested, options, true);
		case "string":
		case "fixed_string":
			return new TextWriter(options, options.stringAsString ? "string" : "binary", isNullable);
		case "datetime":
			return new TimeWriter(options, -1, isNullable);
		case "datetime64":
			return new TimeWriter(options, (type as DateTime64Type).scale, isNullable);
		case "decimal32":
		case "decimal64":
		case "decimal128":
			return new DecimalWriter(options, type as DecimalType, isNullable);
		case "array":
			return new ListWriter(options, "list", [(type as ArrayType).nested]);
		case "map":
			return new ListWriter(options, "map", [(type as MapType).key, (type as MapType).value]);
		case "tuple":
			return new StructWriter(options, (type as TupleType).elements, (type as TupleType).names);
	}
	const kind = simple[type.id];
	switch (kind) {
		case "boolean":
			return new BooleanWriter(options, isNullable);
		case "byte":
			return new ByteColumnWriter(options, isNullable);
		case "short":
		case "int":
		case "long":
		case "date":
			return new IntegerWriter(options, kind, isNullable);
		case "float":
		case "double":
			return new FloatWriter(options, kind, isNullable);
		case "binary":
			return new TextWriter(options, kind, isNullable);
	}
	throw new DbError("ILLEGAL_COLUMN", `Type ${type.name} is not supported for ORC output format`);
}
