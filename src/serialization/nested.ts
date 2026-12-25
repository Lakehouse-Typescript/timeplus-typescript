import {
	type ArrayBuilder,
	type Column,
	ColumnArray,
	type ColumnBuilder,
	ColumnMap,
	ColumnTuple,
	type MapBuilder,
	type TupleBuilder,
} from "../columns/index.ts";
import { stringToBytes } from "../common/bstr.ts";
import { ByteReader, ByteWriter } from "../common/bytes.ts";
import { DbError } from "../common/errors.ts";
import type { ArrayType, MapType, TupleType } from "../types/index.ts";
import { BaseSerialization, readFixed } from "./base.ts";
import type { FormatSettings } from "./format-settings.ts";
import { holdsNull, parseOrDefault } from "./nullable.ts";
import { skipJsonField } from "./read-field.ts";
import { nextBytes, notExpected, readCsvString, readQuotedBy, takeByte, tryByte } from "./read-text.ts";
import type { BulkReadOptions, BulkWriteOptions, Substream, SubstreamPath, TextMode } from "./serialization.ts";
import { writeStringText } from "./simple.ts";

const sizesStream: Substream = { kind: "array_sizes" };
const arrayElements: Substream = { kind: "array_elements" };

const maxArraySize = 2 ** 30;

/** Reads a part of a value; null becomes the default for types without null if the settings say so. */
function parseElement(
	element: BaseSerialization,
	mode: TextMode,
	input: ByteReader,
	output: ColumnBuilder,
	settings: FormatSettings,
	strict: boolean,
): boolean {
	if (settings.nullAsDefault && !holdsNull(element)) return parseOrDefault(element, mode, input, output, settings, strict);
	return element.parse(mode, input, output, settings, strict);
}

/** Reads something that can fail in the middle; rows that are half there are taken away again by `restore`. */
function guarded(read: () => boolean, strict: boolean, restore: () => void): boolean {
	try {
		if (read()) return true;
	} catch (error) {
		restore();
		if (strict || !(error instanceof DbError)) throw error;
		return false;
	}
	restore();
	return false;
}

function indentLine(output: ByteWriter, settings: FormatSettings, indent: number): void {
	const count = indent * settings.json.prettyIndent;
	for (let i = 0; i < count; i++) output.u8(32);
}

/** Writes the lines of an object or an array of JSON. */
function writeLines(
	output: ByteWriter,
	settings: FormatSettings,
	indent: number,
	brackets: string,
	count: number,
	write: (index: number) => void,
): void {
	output.text(`${brackets[0]}\n`);
	for (let i = 0; i < count; i++) {
		if (i > 0) output.text(",\n");
		indentLine(output, settings, indent + 1);
		write(i);
	}
	output.u8(10);
	indentLine(output, settings, indent);
	output.text(brackets[1]!);
}

/** Writes the text that a value has as in SQL as one value of CSV. */
function writeAsCsvString(self: BaseSerialization, column: Column, row: number, output: ByteWriter, settings: FormatSettings): void {
	const text = new ByteWriter(64);
	self.writeText("plain", column, row, text, settings);
	writeStringText("csv", output, settings, text.view());
}

/** Reads a value of CSV and gives a reader for what is in it. The bytes are copied, because reading inside of them may use the same memory. */
function csvValueReader(input: ByteReader, settings: FormatSettings, strict: boolean): ByteReader {
	const { bytes, start, end } = readCsvString(input, settings.csv, false, strict);
	return bytes === input.bytes ? new ByteReader(bytes, start, end) : new ByteReader(bytes.slice(start, end));
}

function checkArraySize(size: number, settings: FormatSettings, what: string): void {
	const limit = settings.binary.maxArraySize;
	if (limit !== 0 && size > limit) {
		throw new DbError(
			"TOO_LARGE_ARRAY_SIZE",
			`Too large ${what} size: ${size}. The maximum is: ${limit}. To increase the maximum, use setting format_binary_max_array_size`,
		);
	}
}

export class ArraySerialization extends BaseSerialization {
	declare readonly type: ArrayType;
	readonly nested: BaseSerialization;

	constructor(type: ArrayType, nested: BaseSerialization) {
		super(type);
		this.nested = nested;
	}

	streams(path: SubstreamPath, visit: (path: SubstreamPath) => void, column?: Column): void {
		visit([...path, sizesStream]);
		this.nested.streams([...path, arrayElements], visit, (column as ColumnArray | undefined)?.data);
	}

	override writePrefix(column: Column, path: SubstreamPath, options: BulkWriteOptions): unknown {
		return this.nested.writePrefix((column as ColumnArray).data, [...path, arrayElements], options);
	}

	writeBulk(column: Column, start: number, end: number, path: SubstreamPath, options: BulkWriteOptions, state: unknown): void {
		const { offsets, data } = column as ColumnArray;
		const output = options.stream([...path, sizesStream]);
		if (output) {
			// The native format has the ends of the arrays, and files have their lengths. Both have 64 bits.
			const values = new Uint32Array((end - start) * 2);
			const base = offsets[start]!;
			for (let row = start, at = 0; row < end; row++, at += 2) {
				values[at] = offsets[row + 1]! - (options.native ? base : offsets[row]!);
			}
			output.raw(values);
		}
		const from = offsets[start]!;
		const to = offsets[end]!;
		if (options.native || to > from) this.nested.writeBulk(data, from, to, [...path, arrayElements], options, state);
	}

	override writeSuffix(path: SubstreamPath, options: BulkWriteOptions, state: unknown): void {
		this.nested.writeSuffix([...path, arrayElements], options, state);
	}

	override readPrefix(path: SubstreamPath, options: BulkReadOptions): unknown {
		return this.nested.readPrefix([...path, arrayElements], options);
	}

	readBulk(rows: number, path: SubstreamPath, options: BulkReadOptions, state: unknown): Column {
		const input = options.stream([...path, sizesStream]);
		const values = new Uint32Array(input ? readFixed(input, rows, 8) : new ArrayBuffer(0));
		const count = values.length / 2;
		const offsets = new Uint32Array(count + 1);
		let total = 0;
		for (let row = 0; row < count; row++) {
			const value = values[2 * row]! + values[2 * row + 1]! * 4294967296;
			if (options.native) total = value;
			else {
				if (value > maxArraySize) throw new DbError("TOO_LARGE_ARRAY_SIZE", `Array size is too large: ${value}`);
				total += value;
			}
			offsets[row + 1] = total;
		}
		if (total > maxArraySize) throw new DbError("TOO_LARGE_ARRAY_SIZE", `Array sizes are too large: ${total}`);
		const data = this.nested.readBulk(total, [...path, arrayElements], options, state);
		if (data.size !== 0 && data.size !== total) {
			throw new DbError("CANNOT_READ_ALL_DATA", `Cannot read all array values: read just ${data.size} of ${total}`);
		}
		return new ColumnArray(offsets, data);
	}

	writeBinary(column: Column, row: number, output: ByteWriter, settings: FormatSettings): void {
		const { offsets, data } = column as ColumnArray;
		output.varUInt(offsets[row + 1]! - offsets[row]!);
		for (let i = offsets[row]!; i < offsets[row + 1]!; i++) this.nested.writeBinary(data, i, output, settings);
	}

	readBinary(input: ByteReader, output: ColumnBuilder, settings: FormatSettings): void {
		const builder = output as ArrayBuilder;
		const size = input.varUInt();
		checkArraySize(size, settings, "array");
		const before = builder.data.size;
		const read = () => {
			for (let i = 0; i < size; i++) this.nested.readBinary(input, builder.data, settings);
			return true;
		};
		guarded(read, true, () => builder.data.pop(builder.data.size - before));
		builder.commit();
	}

	writeText(mode: TextMode, column: Column, row: number, output: ByteWriter, settings: FormatSettings): void {
		if (mode === "csv") {
			writeAsCsvString(this, column, row, output, settings);
			return;
		}
		const { offsets, data } = column as ColumnArray;
		if (mode === "xml") {
			output.text("<array>");
			for (let i = offsets[row]!; i < offsets[row + 1]!; i++) {
				output.text("<elem>");
				this.nested.writeText("xml", data, i, output, settings);
				output.text("</elem>");
			}
			output.text("</array>");
			return;
		}
		const inner = mode === "json" ? "json" : "quoted";
		output.u8(91);
		for (let i = offsets[row]!; i < offsets[row + 1]!; i++) {
			if (i > offsets[row]!) output.u8(44);
			this.nested.writeText(inner, data, i, output, settings);
		}
		output.u8(93);
	}

	override writeJsonPretty(column: Column, row: number, output: ByteWriter, settings: FormatSettings, indent: number): void {
		const { offsets, data } = column as ColumnArray;
		const start = offsets[row]!;
		const count = offsets[row + 1]! - start;
		if (count === 0) output.text("[]");
		else {
			writeLines(output, settings, indent, "[]", count, (i) => {
				this.nested.writeJsonPretty(data, start + i, output, settings, indent + 1);
			});
		}
	}

	/** Reads the elements. Without brackets around them they go up to the end of the input. */
	#parseElements(
		mode: TextMode,
		input: ByteReader,
		output: ArrayBuilder,
		settings: FormatSettings,
		strict: boolean,
		bracketsOptional: boolean,
	): boolean {
		const hasBrackets = tryByte(input, 91);
		if (!hasBrackets && !bracketsOptional) {
			if (strict) throw new DbError("CANNOT_READ_ARRAY_FROM_TEXT", "Array does not start with '[' character");
			return false;
		}
		const before = output.data.size;
		const read = (): boolean => {
			for (let first = true; !input.atEnd && input.peek() !== 93; first = false) {
				if (!first && !tryByte(input, 44)) {
					if (!strict) return false;
					throw new DbError(
						"CANNOT_READ_ARRAY_FROM_TEXT",
						`Cannot read array from text, expected comma or end of array, found '${nextBytes(input, 1)}'`,
					);
				}
				input.skipWhitespace();
				if (input.peek() === 93) break;
				if (!parseElement(this.nested, mode, input, output.data, settings, strict)) return false;
				input.skipWhitespace();
			}
			if (hasBrackets) return takeByte(input, 93, strict);
			if (!input.atEnd && strict) notExpected("eof", input);
			return input.atEnd;
		};
		if (!guarded(read, strict, () => output.data.pop(output.data.size - before))) return false;
		output.commit();
		return true;
	}

	parse(mode: TextMode, input: ByteReader, output: ColumnBuilder, settings: FormatSettings, strict: boolean): boolean {
		const builder = output as ArrayBuilder;
		switch (mode) {
			case "json":
				return this.#parseElements("json", input, builder, settings, strict, false);
			case "csv": {
				const inner = settings.csv.arraysAsNestedCsv ? "csv" : "quoted";
				return this.#parseElements(inner, csvValueReader(input, settings, strict), builder, settings, strict, true);
			}
			case "raw":
				return this.parseRaw(input, output, settings, strict);
			default:
				if (!this.#parseElements("quoted", input, builder, settings, strict, false)) return false;
				return mode !== "plain" || this.finishWhole(input, output, settings, strict, "array");
		}
	}
}

export class TupleSerialization extends BaseSerialization {
	declare readonly type: TupleType;
	readonly elements: readonly BaseSerialization[];
	readonly #steps: readonly Substream[];
	readonly #keys: readonly Uint8Array[];
	readonly #positions = new Map<string, number>();

	constructor(type: TupleType, elements: readonly BaseSerialization[]) {
		super(type);
		this.elements = elements;
		this.#steps = type.names.map((name) => ({ kind: "tuple_element", name }));
		this.#keys = type.names.map(stringToBytes);
		type.names.forEach((name, i) => {
			this.#positions.set(name, i);
		});
	}

	streams(path: SubstreamPath, visit: (path: SubstreamPath) => void, column?: Column): void {
		this.elements.forEach((element, i) => {
			element.streams([...path, this.#steps[i]!], visit, (column as ColumnTuple | undefined)?.elements[i]);
		});
	}

	override writePrefix(column: Column, path: SubstreamPath, options: BulkWriteOptions): unknown {
		return this.elements.map((element, i) =>
			element.writePrefix((column as ColumnTuple).elements[i]!, [...path, this.#steps[i]!], options),
		);
	}

	writeBulk(column: Column, start: number, end: number, path: SubstreamPath, options: BulkWriteOptions, state: unknown): void {
		this.elements.forEach((element, i) => {
			const step = [...path, this.#steps[i]!];
			element.writeBulk((column as ColumnTuple).elements[i]!, start, end, step, options, (state as unknown[])[i]);
		});
	}

	override writeSuffix(path: SubstreamPath, options: BulkWriteOptions, state: unknown): void {
		this.elements.forEach((element, i) => {
			element.writeSuffix([...path, this.#steps[i]!], options, (state as unknown[])[i]);
		});
	}

	override readPrefix(path: SubstreamPath, options: BulkReadOptions): unknown {
		return this.elements.map((element, i) => element.readPrefix([...path, this.#steps[i]!], options));
	}

	readBulk(rows: number, path: SubstreamPath, options: BulkReadOptions, state: unknown): Column {
		if (this.elements.length === 0) return new ColumnTuple([], rows);
		return new ColumnTuple(
			this.elements.map((element, i) => element.readBulk(rows, [...path, this.#steps[i]!], options, (state as unknown[])[i])),
		);
	}

	writeBinary(column: Column, row: number, output: ByteWriter, settings: FormatSettings): void {
		const { elements } = column as ColumnTuple;
		for (let i = 0; i < elements.length; i++) this.elements[i]!.writeBinary(elements[i]!, row, output, settings);
	}

	readBinary(input: ByteReader, output: ColumnBuilder, settings: FormatSettings): void {
		this.#fill(output as TupleBuilder, true, () => {
			const { elements } = output as TupleBuilder;
			for (let i = 0; i < elements.length; i++) this.elements[i]!.readBinary(input, elements[i]!, settings);
			return true;
		});
	}

	/** Lets `read` add one value to each element. If that fails, the elements are left as they were. */
	#fill(output: TupleBuilder, strict: boolean, read: () => boolean): boolean {
		const { size } = output;
		const restore = () => {
			for (const element of output.elements) if (element.size > size) element.pop(element.size - size);
		};
		const readAll = () => {
			if (!read()) return false;
			for (const element of output.elements) {
				if (element.size === size + 1) continue;
				if (!strict) return false;
				throw new DbError("SIZES_OF_COLUMNS_IN_TUPLE_DOESNT_MATCH", "Cannot read a tuple because not all elements are present");
			}
			return true;
		};
		if (!guarded(readAll, strict, restore)) return false;
		output.commit();
		return true;
	}

	writeText(mode: TextMode, column: Column, row: number, output: ByteWriter, settings: FormatSettings): void {
		const { elements } = column as ColumnTuple;
		const count = elements.length;
		if (mode === "xml") {
			output.text("<tuple>");
			for (let i = 0; i < count; i++) {
				output.text("<elem>");
				this.elements[i]!.writeText("xml", elements[i]!, row, output, settings);
				output.text("</elem>");
			}
			output.text("</tuple>");
		} else if (mode === "csv") {
			for (let i = 0; i < count; i++) {
				if (i > 0) output.u8(settings.csv.tupleDelimiter);
				this.elements[i]!.writeText("csv", elements[i]!, row, output, settings);
			}
		} else if (mode === "json") {
			const asObject = settings.json.writeNamedTuplesAsObjects && this.type.hasNames;
			output.u8(asObject ? 123 : 91);
			for (let i = 0; i < count; i++) {
				if (i > 0) output.u8(44);
				if (asObject) {
					writeStringText("json", output, settings, this.#keys[i]!);
					output.u8(58);
				}
				this.elements[i]!.writeText("json", elements[i]!, row, output, settings);
			}
			output.u8(asObject ? 125 : 93);
		} else {
			output.u8(40);
			for (let i = 0; i < count; i++) {
				if (i > 0) output.u8(44);
				this.elements[i]!.writeText("quoted", elements[i]!, row, output, settings);
			}
			output.u8(41);
		}
	}

	override writeJsonPretty(column: Column, row: number, output: ByteWriter, settings: FormatSettings, indent: number): void {
		const { elements } = column as ColumnTuple;
		const asObject = settings.json.writeNamedTuplesAsObjects && this.type.hasNames;
		const shown: number[] = [];
		for (let i = 0; i < elements.length; i++) {
			if (!asObject || !settings.json.skipNullsInNamedTuples || !elements[i]!.isNullAt(row)) shown.push(i);
		}
		writeLines(output, settings, indent, asObject ? "{}" : "[]", shown.length, (index) => {
			const i = shown[index]!;
			if (asObject) {
				writeStringText("json", output, settings, this.#keys[i]!);
				output.text(": ");
			}
			this.elements[i]!.writeJsonPretty(elements[i]!, row, output, settings, indent + 1);
		});
	}

	/** Reads elements in their order between brackets. */
	#parseList(input: ByteReader, output: TupleBuilder, settings: FormatSettings, strict: boolean, mode: "quoted" | "json"): boolean {
		if (mode === "json") input.skipWhitespace();
		if (!takeByte(input, mode === "json" ? 91 : 40, strict)) return false;
		return this.#fill(output, strict, () => {
			const count = this.elements.length;
			for (let i = 0; i < count; i++) {
				input.skipWhitespace();
				if (i > 0) {
					if (!takeByte(input, 44, strict)) return false;
					input.skipWhitespace();
				}
				if (!parseElement(this.elements[i]!, mode, input, output.elements[i]!, settings, strict)) return false;
			}
			input.skipWhitespace();
			if (mode === "json") return takeByte(input, 93, strict);
			// (1,) is a tuple of one element
			if (count === 1 && tryByte(input, 44)) input.skipWhitespace();
			return takeByte(input, 41, strict);
		});
	}

	/** Reads elements by their names from an object of JSON. */
	#parseObject(input: ByteReader, output: TupleBuilder, settings: FormatSettings, strict: boolean): boolean {
		const { json } = settings;
		const fail = (code: "INCORRECT_DATA" | "NOT_FOUND_COLUMN_IN_BLOCK", message: string): boolean => {
			if (strict) throw new DbError(code, message);
			return false;
		};
		input.skipWhitespace();
		if (!takeByte(input, 123, strict)) return false;
		input.skipWhitespace();
		return this.#fill(output, strict, () => {
			const count = this.elements.length;
			const seen: boolean[] = new Array(count).fill(false);
			let processed = 0;
			for (let first = true; !input.atEnd && input.peek() !== 125; first = false) {
				if (!json.ignoreUnknownInNamedTuple && processed === count) {
					return fail(
						"INCORRECT_DATA",
						`Unexpected number of elements in named tuple. Expected no more than ${count} (consider enabling input_format_json_ignore_unknown_keys_in_named_tuple setting)`,
					);
				}
				if (!first) {
					if (!takeByte(input, 44, strict)) return false;
					input.skipWhitespace();
				}
				const name = readQuotedBy(input, 34, false, strict)?.toString();
				if (name === undefined) return false;
				input.skipWhitespace();
				if (!takeByte(input, 58, strict)) return false;
				input.skipWhitespace();
				const position = this.#positions.get(name);
				if (position === undefined) {
					if (!json.ignoreUnknownInNamedTuple) {
						return fail(
							"NOT_FOUND_COLUMN_IN_BLOCK",
							`Tuple doesn't have element with name '${name}', enable setting input_format_json_ignore_unknown_keys_in_named_tuple`,
						);
					}
					if (!skipJsonField(input, name, json, strict)) return false;
					input.skipWhitespace();
					continue;
				}
				seen[position] = true;
				try {
					if (!parseElement(this.elements[position]!, "json", input, output.elements[position]!, settings, strict)) return false;
				} catch (error) {
					if (error instanceof DbError) error.addMessage(`(while reading the value of nested key ${name})`);
					throw error;
				}
				input.skipWhitespace();
				processed++;
			}
			if (!takeByte(input, 125, strict)) return false;
			for (let i = 0; processed !== count && i < count; i++) {
				if (seen[i]) continue;
				if (!json.defaultsForMissingInNamedTuple) {
					return fail(
						"INCORRECT_DATA",
						`JSON object doesn't contain tuple element ${this.type.names[i]}. If you want to insert defaults in case of missing elements, enable setting input_format_json_defaults_for_missing_elements_in_named_tuple`,
					);
				}
				output.elements[i]!.appendDefault();
			}
			return true;
		});
	}

	#parseCsv(input: ByteReader, output: TupleBuilder, settings: FormatSettings, strict: boolean): boolean {
		return this.#fill(output, strict, () => {
			for (let i = 0; i < this.elements.length; i++) {
				if (i > 0) {
					input.skipWhitespace();
					if (!takeByte(input, settings.csv.tupleDelimiter, strict)) return false;
					input.skipWhitespace();
				}
				if (!parseElement(this.elements[i]!, "csv", input, output.elements[i]!, settings, strict)) return false;
			}
			return true;
		});
	}

	parse(mode: TextMode, input: ByteReader, output: ColumnBuilder, settings: FormatSettings, strict: boolean): boolean {
		const builder = output as TupleBuilder;
		switch (mode) {
			case "json":
				if (settings.json.readNamedTuplesAsObjects && this.type.hasNames) return this.#parseObject(input, builder, settings, strict);
				return this.#parseList(input, builder, settings, strict, "json");
			case "csv":
				return this.#parseCsv(input, builder, settings, strict);
			case "raw":
				return this.parseRaw(input, output, settings, strict);
			default:
				if (!this.#parseList(input, builder, settings, strict, "quoted")) return false;
				return mode !== "plain" || this.finishWhole(input, output, settings, strict, "Tuple");
		}
	}
}

export class MapSerialization extends BaseSerialization {
	declare readonly type: MapType;
	readonly nested: ArraySerialization;
	readonly key: BaseSerialization;
	readonly value: BaseSerialization;

	constructor(type: MapType, nested: ArraySerialization) {
		super(type);
		this.nested = nested;
		[this.key, this.value] = (nested.nested as TupleSerialization).elements as [BaseSerialization, BaseSerialization];
	}

	streams(path: SubstreamPath, visit: (path: SubstreamPath) => void, column?: Column): void {
		this.nested.streams(path, visit, (column as ColumnMap | undefined)?.nested);
	}

	override writePrefix(column: Column, path: SubstreamPath, options: BulkWriteOptions): unknown {
		return this.nested.writePrefix((column as ColumnMap).nested, path, options);
	}

	writeBulk(column: Column, start: number, end: number, path: SubstreamPath, options: BulkWriteOptions, state: unknown): void {
		this.nested.writeBulk((column as ColumnMap).nested, start, end, path, options, state);
	}

	override writeSuffix(path: SubstreamPath, options: BulkWriteOptions, state: unknown): void {
		this.nested.writeSuffix(path, options, state);
	}

	override readPrefix(path: SubstreamPath, options: BulkReadOptions): unknown {
		return this.nested.readPrefix(path, options);
	}

	readBulk(rows: number, path: SubstreamPath, options: BulkReadOptions, state: unknown): Column {
		return new ColumnMap(this.nested.readBulk(rows, path, options, state) as ColumnArray);
	}

	writeBinary(column: Column, row: number, output: ByteWriter, settings: FormatSettings): void {
		this.nested.writeBinary((column as ColumnMap).nested, row, output, settings);
	}

	readBinary(input: ByteReader, output: ColumnBuilder, settings: FormatSettings): void {
		const { data } = (output as MapBuilder).nested;
		const { elements } = data as TupleBuilder;
		const size = input.varUInt();
		checkArraySize(size, settings, "map");
		this.#fill(output as MapBuilder, true, () => {
			for (let i = 0; i < size; i++) {
				this.key.readBinary(input, elements[0]!, settings);
				this.value.readBinary(input, elements[1]!, settings);
				(data as TupleBuilder).commit();
			}
			return true;
		});
	}

	#fill(output: MapBuilder, strict: boolean, read: () => boolean): boolean {
		const data = output.nested.data as TupleBuilder;
		const before = data.size;
		const restore = () => {
			for (const element of data.elements) if (element.size > before) element.pop(element.size - before);
			data.size = before;
		};
		if (!guarded(read, strict, restore)) return false;
		output.nested.commit();
		return true;
	}

	/** Writes a key as a string of JSON. */
	#writeJsonKey(column: Column, row: number, output: ByteWriter, settings: FormatSettings): void {
		const text = new ByteWriter(32);
		this.key.writeText("plain", column, row, text, settings);
		writeStringText("json", output, settings, text.view());
	}

	writeText(mode: TextMode, column: Column, row: number, output: ByteWriter, settings: FormatSettings): void {
		if (mode === "csv") {
			writeAsCsvString(this, column, row, output, settings);
			return;
		}
		const { offsets, keys, values } = column as ColumnMap;
		const start = offsets[row]!;
		const end = offsets[row + 1]!;
		if (mode === "xml") {
			output.text("<map>");
			for (let i = start; i < end; i++) {
				output.text("<elem><key>");
				this.key.writeText("xml", keys, i, output, settings);
				output.text("</key><value>");
				this.value.writeText("xml", values, i, output, settings);
				output.text("</value></elem>");
			}
			output.text("</map>");
			return;
		}
		output.u8(123);
		for (let i = start; i < end; i++) {
			if (i > start) output.u8(44);
			if (mode === "json") this.#writeJsonKey(keys, i, output, settings);
			else this.key.writeText("quoted", keys, i, output, settings);
			output.u8(58);
			this.value.writeText(mode === "json" ? "json" : "quoted", values, i, output, settings);
		}
		output.u8(125);
	}

	override writeJsonPretty(column: Column, row: number, output: ByteWriter, settings: FormatSettings, indent: number): void {
		const { offsets, keys, values } = column as ColumnMap;
		const start = offsets[row]!;
		const count = offsets[row + 1]! - start;
		if (count === 0) output.text("{}");
		else {
			writeLines(output, settings, indent, "{}", count, (i) => {
				this.#writeJsonKey(keys, start + i, output, settings);
				output.text(": ");
				this.value.writeJsonPretty(values, start + i, output, settings, indent + 1);
			});
		}
	}

	#parsePairs(mode: "json" | "quoted", input: ByteReader, output: MapBuilder, settings: FormatSettings, strict: boolean): boolean {
		const data = output.nested.data as TupleBuilder;
		if (!takeByte(input, 123, strict)) return false;
		return this.#fill(output, strict, () => {
			for (let first = true; !input.atEnd && input.peek() !== 125; first = false) {
				if (!first && !tryByte(input, 44)) {
					if (strict) throw new DbError("CANNOT_READ_MAP_FROM_TEXT", "Cannot read Map from text");
					return false;
				}
				input.skipWhitespace();
				if (input.peek() === 125) break;
				if (!parseElement(this.key, mode, input, data.elements[0]!, settings, strict)) return false;
				input.skipWhitespace();
				if (!takeByte(input, 58, strict)) return false;
				input.skipWhitespace();
				if (!parseElement(this.value, mode, input, data.elements[1]!, settings, strict)) return false;
				data.commit();
				input.skipWhitespace();
			}
			return tryByte(input, 125) || (strict && notExpected("}", input));
		});
	}

	parse(mode: TextMode, input: ByteReader, output: ColumnBuilder, settings: FormatSettings, strict: boolean): boolean {
		const builder = output as MapBuilder;
		switch (mode) {
			case "json":
				return this.#parsePairs("json", input, builder, settings, strict);
			case "csv": {
				const value = csvValueReader(input, settings, strict);
				return this.parse("plain", value, output, settings, strict);
			}
			case "raw":
				return this.parseRaw(input, output, settings, strict);
			default:
				if (!this.#parsePairs("quoted", input, builder, settings, strict)) return false;
				return mode !== "plain" || this.finishWhole(input, output, settings, strict, "map");
		}
	}
}
