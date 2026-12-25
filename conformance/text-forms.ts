/** Rows of one column in the text formats, with our own code. */
import type { Column } from "../src/columns/index.ts";
import { ByteReader, ByteWriter } from "../src/common/bytes.ts";
import { Settings } from "../src/common/settings.ts";
import { formatSettingsFrom } from "../src/serialization/format-settings.ts";
import { type FormatSettings, getSerialization, type TextMode } from "../src/serialization/index.ts";
import type { DataType } from "../src/types/index.ts";

export interface TextForm {
	readonly format: string;
	readonly mode: TextMode;
	readonly before: string;
	readonly after: string;
	readonly between?: string;
	readonly settings?: Readonly<Record<string, string>>;
}

/** What stands around the only column of a row in a format. */
export const textForms: readonly TextForm[] = [
	{ format: "TabSeparated", mode: "escaped", before: "", after: "\n" },
	{ format: "TabSeparatedRaw", mode: "raw", before: "", after: "\n" },
	{ format: "CSV", mode: "csv", before: "", after: "\n" },
	{ format: "Values", mode: "quoted", before: "(", after: ")", between: "," },
	{ format: "JSONCompactEachRow", mode: "json", before: "[", after: "]\n" },
	{
		format: "JSONCompactEachRow",
		mode: "json",
		before: "[",
		after: "]\n",
		settings: {
			output_format_json_quote_64bit_integers: "0",
			output_format_json_quote_denormals: "1",
			output_format_json_named_tuples_as_objects: "0",
			output_format_json_escape_forward_slashes: "0",
			output_format_json_quote_decimals: "1",
			output_format_json_quote_64bit_floats: "1",
			date_time_output_format: "iso",
			output_format_decimal_trailing_zeros: "1",
		},
	},
	{
		format: "CSV",
		mode: "csv",
		before: "",
		after: "\n",
		settings: { date_time_output_format: "unix_timestamp", bool_true_representation: "Yes", format_csv_null_representation: "nil" },
	},
];

export function settingsOf({ settings = {} }: TextForm): FormatSettings {
	const changed = new Settings();
	for (const [name, value] of Object.entries(settings)) changed.set(name, value);
	return formatSettingsFrom(changed);
}

/** NaN and infinity are null in JSON, and raw text does not tell where values end. Floats and times with a fraction are not read as written. */
export function canReadBack(type: string, { mode, settings }: TextForm): boolean {
	return !settings && mode !== "raw" && !/float|datetime64/.test(type);
}

export function rowsText(type: DataType, column: Column, settings: FormatSettings, form: TextForm): string {
	const output = new ByteWriter();
	const serialization = getSerialization(type);
	for (let row = 0; row < column.size; row++) {
		if (row > 0 && form.between) output.text(form.between);
		output.text(form.before);
		serialization.writeText(form.mode, column, row, output, settings);
		output.text(form.after);
	}
	return output.toString();
}

export function readRows(type: DataType, text: Uint8Array, rows: number, settings: FormatSettings, form: TextForm): Column {
	const input = new ByteReader(text);
	const serialization = getSerialization(type);
	const builder = type.builder();
	for (let row = 0; row < rows; row++) {
		if (row > 0 && form.between) input.tryText(form.between);
		if (!input.tryText(form.before)) throw new Error(`No ${form.before} at ${input.position}`);
		serialization.readText(form.mode, input, builder, settings);
		if (!input.tryText(form.after)) throw new Error(`No ${form.after} at ${input.position}`);
	}
	return builder.finish();
}
