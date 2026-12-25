import type { Column } from "../columns/index.ts";
import type { ByteReader, ByteWriter } from "../common/bytes.ts";
import { Settings } from "../common/settings.ts";
import { type FormatSettings, formatSettingsFrom } from "../serialization/format-settings.ts";
import { getSerialization } from "../serialization/index.ts";
import type { DataType } from "../types/index.ts";

let sharedFormat: FormatSettings | undefined;

function format(): FormatSettings {
	sharedFormat ??= formatSettingsFrom(new Settings());
	return sharedFormat;
}

/** Writes a column into a saved state. */
export function saveColumn(output: ByteWriter, type: DataType, column: Column): void {
	const values = column.full();
	const serialization = getSerialization(type);
	const options = { stream: () => output, format: format(), native: true, dictionaryLimit: 0, objectVersion1: false };
	const state = serialization.writePrefix(values, [], options);
	serialization.writeBulk(values, 0, values.size, [], options, state);
	serialization.writeSuffix([], options, state);
}

/** Reads what {@link saveColumn} has written. */
export function loadColumn(input: ByteReader, type: DataType, rows: number): Column {
	const serialization = getSerialization(type);
	const options = { stream: () => input, format: format(), native: true };
	return serialization.readBulk(rows, [], options, serialization.readPrefix([], options));
}
