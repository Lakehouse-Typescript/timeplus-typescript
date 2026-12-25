import type { Header } from "../common/block.ts";
import type { FormatSettings } from "../serialization/index.ts";
import { types } from "../types/index.ts";
import { BinaryReader, NativeInput, NativeSchemaReader, RowBinaryInput } from "./binary-input.ts";
import { CsvInput, CsvReader, findCsvEnd } from "./csv-input.ts";
import { CustomSchemaReader, CustomSeparatedInput } from "./custom-input.ts";
import type { HeaderOptions } from "./field-input.ts";
import type { InputFormat, InputParams } from "./input-format.ts";
import { type ColumnsLayout, JsonColumnsInput, JsonColumnsSchemaReader } from "./json-columns-input.ts";
import {
	findArraysEnd,
	findObjectsEnd,
	JsonAsObjectInput,
	JsonAsStringInput,
	JsonCompactEachRowInput,
	JsonCompactInput,
	JsonEachRowInput,
	JsonInput,
	JsonObjectEachRowInput,
} from "./json-input.ts";
import {
	FixedSchemaReader,
	JsonCompactSchemaReader,
	JsonEachRowSchemaReader,
	JsonObjectSchemaReader,
	MetadataSchemaReader,
} from "./json-schema.ts";
import { LineAsStringInput, RawBlobInput, RegexpInput, RegexpSchemaReader, TskvInput, TskvSchemaReader } from "./lines-input.ts";
import { RawStoreInput } from "./raw-store-input.ts";
import { type Format, registerFormat } from "./registry.ts";
import { FieldSchemaReader, type SchemaReader } from "./schema-reader.ts";
import { TemplateInput, TemplateSchemaReader } from "./template-input.ts";
import { findEscapedLinesEnd, findLinesEnd, findTsvEnd, TabSeparatedInput, TsvReader } from "./tsv-input.ts";
import { findValuesEnd, ValuesInput, ValuesSchemaReader } from "./values-input.ts";

type Creator = (header: Header, settings: FormatSettings, params: InputParams) => InputFormat;
/** Finds the end of the last row if there are at least so many lines. */
type FindLinesEnd = (bytes: Uint8Array, end: number, settings: FormatSettings, least: number, isLive?: boolean) => number;
type Schema = (settings: FormatSettings) => SchemaReader;

const always = (): boolean => true;
const never = (): boolean => false;

function add(names: string | readonly string[], createInput: Creator, more: Omit<Format, "name"> = {}): void {
	for (const name of typeof names === "string" ? [names] : names) registerFormat(name, { createInput, ...more });
}

/** Adds a format under its own name and under those `WithNames` and `WithNamesAndTypes`. */
function addWithLines(
	names: readonly string[],
	create: (header: Header, settings: FormatSettings, params: InputParams, lines: HeaderOptions) => InputFormat,
	findEnd: FindLinesEnd | undefined,
	schema: (settings: FormatSettings, lines: HeaderOptions) => SchemaReader,
): void {
	for (const [ending, lines] of [
		["", { names: false, types: false }],
		["WithNames", { names: true, types: false }],
		["WithNamesAndTypes", { names: true, types: true }],
	] as const) {
		// Any line of the first piece may turn out to be one with names or types.
		const header = Number(lines.names) + Number(lines.types);
		const findRowsEnd: Format["findRowsEnd"] =
			findEnd &&
			((bytes, end, settings, isFirst, isLive) => findEnd(bytes, end, settings, isFirst ? (isLive ? header : 2) + 1 : 0, isLive));
		add(
			names.map((name) => name + ending),
			(header, settings, params) => create(header, settings, params, lines),
			{
				...(findRowsEnd && { findRowsEnd }),
				createSchemaReader: (settings) => schema(settings, lines),
				canReadSomeColumns: lines.names ? (settings) => settings.withNamesUseHeader : never,
			},
		);
	}
}

for (const isRaw of [false, true]) {
	addWithLines(
		isRaw ? ["TSVRaw", "TabSeparatedRaw"] : ["TSV", "TabSeparated"],
		(header, settings, params, lines) => new TabSeparatedInput(header, settings, params, lines, isRaw),
		isRaw ? findLinesEnd : findTsvEnd,
		(settings, lines) =>
			new FieldSchemaReader(settings, new TsvReader(settings, isRaw), isRaw ? "Raw" : "Escaped", {
				...lines,
				detect: settings.tsv.detectHeader,
			}),
	);
}
addWithLines(
	["CSV"],
	(header, settings, params, lines) => new CsvInput(header, settings, params, lines),
	findCsvEnd,
	(settings, lines) => new FieldSchemaReader(settings, new CsvReader(settings), "CSV", { ...lines, detect: settings.csv.detectHeader }),
);

add("Values", (header, settings, params) => new ValuesInput(header, settings, params), {
	findRowsEnd: findValuesEnd,
	createSchemaReader: (settings) => new ValuesSchemaReader(settings),
});

// JSON

for (const inStrings of [false, true]) {
	addWithLines(
		[inStrings ? "JSONCompactStringsEachRow" : "JSONCompactEachRow"],
		(header, settings, params, lines) => new JsonCompactEachRowInput(header, settings, params, lines, inStrings),
		findArraysEnd,
		(settings, lines) => new JsonCompactSchemaReader(settings, lines, inStrings),
	);
}
const eachRow: Schema = (settings) => new JsonEachRowSchemaReader(settings);
const byNames = { canReadSomeColumns: always };
add(["JSONEachRow", "JSONLines", "NDJSON"], (header, settings, params) => new JsonEachRowInput(header, settings, params), {
	...byNames,
	findRowsEnd: findObjectsEnd,
	createSchemaReader: eachRow,
});
add("JSONStringsEachRow", (header, settings, params) => new JsonEachRowInput(header, settings, params, true), {
	...byNames,
	findRowsEnd: findObjectsEnd,
	createSchemaReader: eachRow,
});
add("JSONObjectEachRow", (header, settings, params) => new JsonObjectEachRowInput(header, settings, params), {
	...byNames,
	createSchemaReader: (settings) => new JsonObjectSchemaReader(settings),
});
add("JSON", (header, settings, params) => new JsonInput(header, settings, params), {
	...byNames,
	createSchemaReader: (settings) => new MetadataSchemaReader(settings, false),
});
add("JSONCompact", (header, settings, params) => new JsonCompactInput(header, settings, params), {
	...byNames,
	createSchemaReader: (settings) => new MetadataSchemaReader(settings, false),
});
for (const [name, layout] of [
	["JSONColumns", "named"],
	["JSONCompactColumns", "compact"],
	["JSONColumnsWithMetadata", "metadata"],
] as const satisfies readonly (readonly [string, ColumnsLayout])[]) {
	add(name, (header, settings, params) => new JsonColumnsInput(header, settings, params, layout), {
		canReadSomeColumns: layout === "compact" ? never : always,
		createSchemaReader: (settings) =>
			layout === "metadata" ? new MetadataSchemaReader(settings, false) : new JsonColumnsSchemaReader(settings, layout),
	});
}
add("JSONAsString", (header, settings, params) => new JsonAsStringInput(header, settings, params), {
	findRowsEnd: findObjectsEnd,
	hasFixedColumns: true,
	createSchemaReader: () => new FixedSchemaReader([{ name: "json", type: types.string }]),
});
add("JSONAsObject", (header, settings, params) => new JsonAsObjectInput(header, settings, params), {
	findRowsEnd: findObjectsEnd,
});

// Texts whose form the user sets

for (const ignoresSpaces of [false, true]) {
	addWithLines(
		[ignoresSpaces ? "CustomSeparatedIgnoreSpaces" : "CustomSeparated"],
		(header, settings, params, lines) => new CustomSeparatedInput(header, settings, params, lines, ignoresSpaces),
		undefined,
		(settings, lines) => new CustomSchemaReader(settings, lines, ignoresSpaces),
	);
	add(
		ignoresSpaces ? "TemplateIgnoreSpaces" : "Template",
		(header, settings, params) => new TemplateInput(header, settings, params, ignoresSpaces),
		{ createSchemaReader: (settings) => new TemplateSchemaReader(settings, ignoresSpaces) },
	);
}
add("Regexp", (header, settings, params) => new RegexpInput(header, settings, params), {
	findRowsEnd: (bytes, end, settings) => findLinesEnd(bytes, end, settings, 0),
	createSchemaReader: (settings) => new RegexpSchemaReader(settings),
});

// Lines

add("TSKV", (header, settings, params) => new TskvInput(header, settings, params), {
	...byNames,
	findRowsEnd: findEscapedLinesEnd,
	createSchemaReader: (settings) => new TskvSchemaReader(settings),
});
add("LineAsString", (header, settings, params) => new LineAsStringInput(header, settings, params), {
	hasFixedColumns: true,
	createSchemaReader: () => new FixedSchemaReader([{ name: "line", type: types.string }]),
});
add("RawBLOB", (header, settings, params) => new RawBlobInput(header, settings, params), {
	hasFixedColumns: true,
	createSchemaReader: () => new FixedSchemaReader([{ name: "raw_blob", type: types.string }]),
});
add("RawStoreEachRow", (header, settings, params) => new RawStoreInput(header, settings, params), { findRowsEnd: findObjectsEnd });

// Bytes

add("RowBinary", (header, settings, params) => new RowBinaryInput(header, settings, params, { names: false, types: false }));
add("RowBinaryWithNames", (header, settings, params) => new RowBinaryInput(header, settings, params, { names: true, types: false }), {
	canReadSomeColumns: (settings) => settings.withNamesUseHeader,
});
const namesAndTypes = { names: true, types: true, isBinary: true };
add("RowBinaryWithNamesAndTypes", (header, settings, params) => new RowBinaryInput(header, settings, params, namesAndTypes), {
	canReadSomeColumns: (settings) => settings.withNamesUseHeader,
	createSchemaReader: (settings) => new FieldSchemaReader(settings, new BinaryReader(settings), "None", namesAndTypes),
});
add("Native", (header, settings, params) => new NativeInput(header, settings, params), {
	...byNames,
	createSchemaReader: (settings) => new NativeSchemaReader(settings),
});
