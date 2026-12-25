import { type Column, type ColumnBuilder, ColumnNullable, type NullableBuilder } from "../columns/index.ts";
import { bytesToString } from "../common/bstr.ts";
import { type ByteReader, ByteWriter } from "../common/bytes.ts";
import { DbError } from "../common/errors.ts";
import type { NullableType } from "../types/index.ts";
import { BaseSerialization, readFixed } from "./base.ts";
import type { FormatSettings } from "./format-settings.ts";
import { matchAnyCase, takeText } from "./read-text.ts";
import type { BulkReadOptions, BulkWriteOptions, Serialization, Substream, SubstreamPath, TextMode } from "./serialization.ts";

const nullMapStream: Substream = { kind: "null_map" };
const elementsStream: Substream = { kind: "nullable_elements" };

/** `ᴺᵁᴸᴸ` in UTF-8. */
const smallNull = "\xe1\xb4\xba\xe1\xb5\x81\xe1\xb4\xb8\xe1\xb4\xb8";

/** The text of null, of which only that in XML is not a matter of settings. */
export function nullText(mode: TextMode, settings: FormatSettings): string {
	switch (mode) {
		case "escaped":
		case "raw":
			return settings.tsv.nullText;
		case "csv":
			return settings.csv.nullText;
		case "quoted":
			return "NULL";
		case "json":
			return "null";
		case "xml":
			return "\\N";
		case "plain":
			return settings.pretty.ascii ? "NULL" : smallNull;
	}
}

/** Takes null if it comes next as a whole value, and else leaves the input where it is. */
export function takeNull(mode: TextMode, input: ByteReader, settings: FormatSettings): boolean {
	const start = input.position;
	let found = false;
	switch (mode) {
		case "json":
			// A value that starts with an n can only be null.
			if (input.peek() !== 110) return false;
			return takeText(input, "null", true);
		case "quoted":
			found = (input.peek() | 32) === 110 && matchAnyCase(input, "null");
			break;
		case "csv": {
			if (input.atEnd || !input.tryText(settings.csv.nullText)) return false;
			const { customDelimiter, delimiter } = settings.csv;
			const next = input.peek();
			if (next === 10 || next === 13 || next < 0) found = true;
			else if (customDelimiter === "") found = next === delimiter;
			else {
				const end = input.position;
				found = input.tryText(customDelimiter);
				if (found) input.position = end;
			}
			break;
		}
		case "plain":
			found = matchAnyCase(input, "null") && input.atEnd;
			if (!found) {
				input.position = start;
				found = input.tryText(smallNull) && input.atEnd;
			}
			break;
		default: {
			if (input.atEnd || !input.tryText(settings.tsv.nullText)) return false;
			const next = input.peek();
			found = next < 0 || next === 9 || next === 10 || (next === 13 && settings.tsv.crlfInput);
		}
	}
	if (!found) input.position = start;
	return found;
}

const isLetterN = (byte: number): boolean => byte === 78 || byte === 110;

/** Compares the text at a place with that of null and gives the place where that ended. */
function comparedUntil(mode: TextMode, { bytes, end }: ByteReader, start: number, text: string): number {
	for (let i = 0; i < text.length; i++) {
		const place = start + i;
		const byte = place < end ? bytes[place]! : -1;
		if (byte !== text.charCodeAt(i) && !(mode === "quoted" && byte >= 65 && (byte ^ 32) === text.charCodeAt(i))) return place;
	}
	return start + text.length;
}

/**
 * Proton has to copy what it compares with null if that goes over the end of a buffer. A value has to use up that copy, or the rest would be
 * lost, so that Proton gives up. `start` is the place of the value that was read, the last one of `output`.
 */
function checkCopy(
	mode: TextMode,
	input: ByteReader,
	start: number,
	output: ColumnBuilder,
	nested: Serialization,
	settings: FormatSettings,
): void {
	const { bytes, position } = input;
	const { size, start: before, end: fileEnd } = input.buffers!;
	if (mode === "json" || mode === "plain" || mode === "xml" || start >= input.end) return;
	const text = mode === "quoted" ? "null" : nullText(mode, settings);
	if (mode === "quoted" ? !isLetterN(bytes[start]!) : text !== "" && bytes[start] !== text.charCodeAt(0)) return;
	const from = before + start;
	const available = Math.min(size - (from % size), fileEnd - from);
	const { customDelimiter, delimiter } = settings.csv;
	if (mode === "quoted" ? available >= 4 : available > text.length && !(mode === "csv" && customDelimiter)) return;
	const until = before + comparedUntil(mode, input, start, text);
	const copied = (until === fileEnd ? until : until - (until % size)) - before;
	if (position >= copied || copied <= start) return;
	input.position = copied;
	if (mode === "quoted") {
		const rest = bytesToString(bytes, position, Math.min(position + 10, copied));
		throw new DbError("CANNOT_READ_ALL_DATA", `Error while parsing Nullable: got an unquoted string ${rest} instead of a number`);
	}
	const isCsv = mode === "csv";
	if (isCsv ? /[\r\n]/.test(text) || text.includes(String.fromCharCode(delimiter)) : /[\t\n]/.test(text)) {
		const marks = isCsv ? "format_csv_delimiter, '\\r' or '\\n'" : "'\\t' or '\\n'";
		throw new DbError(
			"CANNOT_READ_ALL_DATA",
			`${isCsv ? "CSV" : "TSV"} custom null representation containing ${marks} may not work correctly for large input.`,
		);
	}
	const parsed = new ByteWriter();
	// Proton looks for the value after it has taken it away, and so finds the one before.
	const values = output.finish();
	const isFirst = values.size === 1;
	nested.writeText(mode, isFirst ? nested.type.defaults(1) : values, isFirst ? 0 : values.size - 2, parsed, settings);
	const shown = bytesToString(bytes, start, Math.min(copied + Math.min(10, size), input.end));
	throw new DbError(
		"CANNOT_READ_ALL_DATA",
		`Error while parsing "${shown}" as Nullable at position ${before + copied}: got "${bytesToString(bytes, start, position)}", which was deserialized as "${parsed.toString()}". It seems that input data is ill-formatted.`,
	);
}

export class NullableSerialization extends BaseSerialization {
	declare readonly type: NullableType;
	readonly nested: BaseSerialization;

	constructor(type: NullableType, nested: BaseSerialization) {
		super(type);
		this.nested = nested;
	}

	streams(path: SubstreamPath, visit: (path: SubstreamPath) => void, column?: Column): void {
		visit([...path, nullMapStream]);
		this.nested.streams([...path, elementsStream], visit, (column as ColumnNullable | undefined)?.nested);
	}

	override writePrefix(column: Column, path: SubstreamPath, options: BulkWriteOptions): unknown {
		return this.nested.writePrefix((column as ColumnNullable).nested, [...path, elementsStream], options);
	}

	writeBulk(column: Column, start: number, end: number, path: SubstreamPath, options: BulkWriteOptions, state: unknown): void {
		const { nulls, nested } = column as ColumnNullable;
		options.stream([...path, nullMapStream])?.append(nulls.subarray(start, end));
		this.nested.writeBulk(nested, start, end, [...path, elementsStream], options, state);
	}

	override writeSuffix(path: SubstreamPath, options: BulkWriteOptions, state: unknown): void {
		this.nested.writeSuffix([...path, elementsStream], options, state);
	}

	override readPrefix(path: SubstreamPath, options: BulkReadOptions): unknown {
		return this.nested.readPrefix([...path, elementsStream], options);
	}

	readBulk(rows: number, path: SubstreamPath, options: BulkReadOptions, state: unknown): Column {
		const input = options.stream([...path, nullMapStream]);
		const nulls = input ? new Uint8Array(readFixed(input, rows, 1)) : new Uint8Array(0);
		return new ColumnNullable(this.nested.readBulk(rows, [...path, elementsStream], options, state), nulls);
	}

	writeBinary(column: Column, row: number, output: ByteWriter, settings: FormatSettings): void {
		const { nested, nulls } = column as ColumnNullable;
		const isNull = nulls[row] !== 0;
		output.u8(isNull ? 1 : 0);
		if (!isNull) this.nested.writeBinary(nested, row, output, settings);
	}

	readBinary(input: ByteReader, output: ColumnBuilder, settings: FormatSettings): void {
		const builder = output as NullableBuilder;
		input.need(1);
		if (input.u8() !== 0) {
			builder.appendDefault();
			return;
		}
		this.nested.readBinary(input, builder.nested, settings);
		builder.commit(false);
	}

	writeText(mode: TextMode, column: Column, row: number, output: ByteWriter, settings: FormatSettings): void {
		const { nested, nulls } = column as ColumnNullable;
		if (nulls[row] !== 0) output.text(nullText(mode, settings));
		else this.nested.writeText(mode, nested, row, output, settings);
	}

	parse(mode: TextMode, input: ByteReader, output: ColumnBuilder, settings: FormatSettings, strict: boolean): boolean {
		const builder = output as NullableBuilder;
		if (takeNull(mode, input, settings)) {
			builder.appendDefault();
			return true;
		}
		const start = input.position;
		if (!this.nested.parse(mode, input, builder.nested, settings, strict)) return false;
		if (input.buffers && strict) checkCopy(mode, input, start, builder.nested, this.nested, settings);
		builder.commit(false);
		return true;
	}
}

/** True if null can be told from other values in columns of this type without help. */
export function holdsNull(serialization: Serialization): boolean {
	const { type } = serialization;
	return (
		type.id === "nullable" || (type.id === "low_cardinality" && (type as unknown as { nested: { id: string } }).nested.id === "nullable")
	);
}

/** Reads a value of a type that has no null; null becomes the default value. */
export function parseOrDefault(
	serialization: BaseSerialization,
	mode: TextMode,
	input: ByteReader,
	output: ColumnBuilder,
	settings: FormatSettings,
	strict: boolean,
): boolean {
	if (takeNull(mode, input, settings)) {
		output.appendDefault();
		return true;
	}
	return serialization.parse(mode, input, output, settings, strict);
}

/** Like {@link parseOrDefault}; gives false if the value was null. */
export function readTextOrDefault(
	serialization: Serialization,
	mode: TextMode,
	input: ByteReader,
	output: ColumnBuilder,
	settings: FormatSettings,
): boolean {
	if (takeNull(mode, input, settings)) {
		output.appendDefault();
		return false;
	}
	const start = input.position;
	serialization.readText(mode, input, output, settings);
	if (input.buffers) checkCopy(mode, input, start, output, serialization, settings);
	return true;
}
