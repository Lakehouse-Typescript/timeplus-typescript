import type { Column, Value } from "../../columns/index.ts";
import type { ByteReader, ByteWriter } from "../../common/bytes.ts";
import { ByteWriter as Writer } from "../../common/bytes.ts";
import { Settings } from "../../common/settings.ts";
import type { LiteralValue } from "../../parser/ast.ts";
import { formatSettingsFrom } from "../../serialization/format-settings.ts";
import { getSerialization } from "../../serialization/index.ts";
import type { DataType } from "../../types/index.ts";

/** Files of parts do not depend on the settings of queries. */
export const storageFormat = formatSettingsFrom(new Settings());

/** Writes one value in the form of `RowBinary`. */
export function writeCell(output: ByteWriter, type: DataType, column: Column, row: number): void {
	getSerialization(type).writeBinary(column, row, output, storageFormat);
}

export function writeValue(output: ByteWriter, type: DataType, value: Value): void {
	writeCell(output, type, type.columnOf([value]), 0);
}

/** Reads `count` values of one type that {@link writeCell} wrote. */
export function readCells(input: ByteReader, type: DataType, count: number): Column {
	const builder = type.builder(count);
	const serialization = getSerialization(type);
	for (let i = 0; i < count; i++) serialization.readBinary(input, builder, storageFormat);
	return builder.finish();
}

/** A value as text, without quotes around it but with quotes inside of arrays and the like. */
export function valueText(type: DataType, value: Value): string {
	const output = new Writer();
	getSerialization(type).writeText("plain", type.columnOf([value]), 0, output, storageFormat);
	return output.toString();
}

/** A whole number that is an argument of an index or an engine; 0 for things that are no whole numbers. */
export const wholeNumber = (literal: LiteralValue | undefined): bigint =>
	literal && "value" in literal && typeof literal.value === "bigint" ? literal.value : 0n;
