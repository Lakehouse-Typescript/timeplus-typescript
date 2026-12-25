import { type Column, type ColumnBuilder, ColumnNullable, type NullableBuilder } from "../columns/index.ts";
import type { ByteReader, ByteWriter } from "../common/bytes.ts";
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
		case "markdown":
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
		if (!this.nested.parse(mode, input, builder.nested, settings, strict)) return false;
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
	serialization.readText(mode, input, output, settings);
	return true;
}
