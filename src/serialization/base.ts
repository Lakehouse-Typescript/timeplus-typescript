import type { Column, ColumnBuilder } from "../columns/index.ts";
import { ByteReader, ByteWriter } from "../common/bytes.ts";
import { DbError } from "../common/errors.ts";
import type { DataType } from "../types/index.ts";
import type { FormatSettings } from "./format-settings.ts";
import { nextBytes, readUntilTab } from "./read-text.ts";
import type { BulkReadOptions, BulkWriteOptions, Serialization, Substream, SubstreamPath, TextMode } from "./serialization.ts";

export const regularStream: Substream = { kind: "regular" };

/** What all kinds of serialization share. */
export abstract class BaseSerialization implements Serialization {
	readonly type: DataType;

	constructor(type: DataType) {
		this.type = type;
	}

	abstract streams(path: SubstreamPath, visit: (path: SubstreamPath) => void, column?: Column): void;
	abstract writeBulk(column: Column, start: number, end: number, path: SubstreamPath, options: BulkWriteOptions, state: unknown): void;
	abstract readBulk(rows: number, path: SubstreamPath, options: BulkReadOptions, state: unknown): Column;

	writePrefix(_column: Column, _path: SubstreamPath, _options: BulkWriteOptions): unknown {
		return undefined;
	}

	writeSuffix(_path: SubstreamPath, _options: BulkWriteOptions, _state: unknown): void {}

	readPrefix(_path: SubstreamPath, _options: BulkReadOptions): unknown {
		return undefined;
	}

	abstract writeBinary(column: Column, row: number, output: ByteWriter, settings: FormatSettings): void;
	abstract readBinary(input: ByteReader, output: ColumnBuilder, settings: FormatSettings): void;

	abstract writeText(mode: TextMode, column: Column, row: number, output: ByteWriter, settings: FormatSettings): void;

	writeJsonPretty(column: Column, row: number, output: ByteWriter, settings: FormatSettings, _indent: number): void {
		this.writeText("json", column, row, output, settings);
	}

	/** Reads one value. If that is not possible, throws if `strict` and else gives false. */
	abstract parse(mode: TextMode, input: ByteReader, output: ColumnBuilder, settings: FormatSettings, strict: boolean): boolean;

	readText(mode: TextMode, input: ByteReader, output: ColumnBuilder, settings: FormatSettings): void {
		this.parse(mode, input, output, settings, true);
	}

	tryReadText(mode: TextMode, input: ByteReader, output: ColumnBuilder, settings: FormatSettings): boolean {
		const size = output.size;
		try {
			return this.parse(mode, input, output, settings, false);
		} catch (error) {
			if (!(error instanceof DbError)) throw error;
			if (output.size > size) output.pop(output.size - size);
			return false;
		}
	}

	/** Reads text up to the next tab or line end as a whole value, which is how `raw` works for most types. */
	protected parseRaw(input: ByteReader, output: ColumnBuilder, settings: FormatSettings, strict: boolean): boolean {
		const { bytes, start, end } = readUntilTab(input);
		return this.parse("plain", new ByteReader(bytes, start, end), output, settings, strict);
	}

	/** Checks that a whole value ended with the input, and takes it away again if not. */
	protected finishWhole(input: ByteReader, output: ColumnBuilder, settings: FormatSettings, strict: boolean, name: string): boolean {
		if (input.atEnd) return true;
		if (strict) unexpectedRest(this, input, output, settings, name);
		output.pop(1);
		return false;
	}
}

/** Throws because there is more input behind the last value of `output`. */
export function unexpectedRest(
	serialization: Serialization,
	input: ByteReader,
	output: ColumnBuilder,
	settings: FormatSettings,
	name: string,
): never {
	const value = output.finish();
	const row = value.size - 1;
	const text = new ByteWriter();
	serialization.writeText("plain", value, row, text, settings);
	if (row > 0) output.appendRange(value, 0, row);
	throw new DbError("UNEXPECTED_DATA_AFTER_PARSED_VALUE", `Unexpected data '${nextBytes(input, 10)}' after parsed ${name} value '${text}'`);
}

/** Types whose columns are one stream of values one after the other. */
export abstract class PlainSerialization extends BaseSerialization {
	streams(path: SubstreamPath, visit: (path: SubstreamPath) => void): void {
		visit([...path, regularStream]);
	}

	protected abstract writeRows(column: Column, start: number, end: number, output: ByteWriter, settings: FormatSettings): void;
	/** Reads as many rows as there are, but not more than `rows`. */
	protected abstract readRows(rows: number, input: ByteReader, settings: FormatSettings): Column;

	writeBulk(column: Column, start: number, end: number, path: SubstreamPath, options: BulkWriteOptions): void {
		const output = options.stream([...path, regularStream]);
		if (output && end > start) this.writeRows(column, start, end, output, options.format);
	}

	readBulk(rows: number, path: SubstreamPath, options: BulkReadOptions): Column {
		const input = options.stream([...path, regularStream]);
		return input ? this.readRows(rows, input, options.format) : this.type.createColumn();
	}
}

/** Copies `rows` times `width` bytes into an array of the right alignment; fewer if the input ends. */
export function readFixed(input: ByteReader, rows: number, width: number): ArrayBuffer {
	const count = Math.min(rows, Math.floor(input.remaining / width));
	const target = new Uint8Array(count * width);
	target.set(input.bytes.subarray(input.position, input.position + target.length));
	input.position = count < rows ? input.end : input.position + target.length;
	return target.buffer;
}

const modes: Partial<Record<TextMode, number>> = { quoted: 39, json: 34, csv: 34 };

/** The quote that stands around text that is not a number, or 0. */
export function quoteOf(mode: TextMode): number {
	return modes[mode] ?? 0;
}
