import type { Header } from "../common/block.ts";
import { changeFormatSettings, type FormatSettings } from "../serialization/index.ts";
import {
	JsonColumnsOutput,
	JsonColumnsWithMetadataOutput,
	JsonCompactColumnsOutput,
	JsonCompactEachRowOutput,
	JsonCompactOutput,
	JsonEachRowOutput,
	JsonEachRowWithProgressOutput,
	JsonObjectEachRowOutput,
	JsonOutput,
	SearchOutput,
} from "./json-output.ts";
import type { OutputFormat } from "./output-format.ts";
import { PrettyCompactOutput, PrettyGridOutput, PrettySpaceOutput } from "./pretty-output.ts";
import { registerFormat } from "./registry.ts";
import { TemplateOutput } from "./template-output.ts";
import {
	CsvOutput,
	CustomSeparatedOutput,
	type HeaderLines,
	MarkdownOutput,
	NativeOutput,
	NullOutput,
	OdbcOutput,
	PostgresOutput,
	RawBlobOutput,
	RowBinaryOutput,
	TabSeparatedOutput,
	TskvOutput,
	ValuesOutput,
	VerticalOutput,
	XmlOutput,
} from "./text-output.ts";

type Creator = (header: Header, settings: FormatSettings) => OutputFormat;
type CreatorWithLines = (header: Header, settings: FormatSettings, lines: HeaderLines) => OutputFormat;

const never = (): boolean => false;

function add(names: string | readonly string[], createOutput: Creator, canAppend?: (settings: FormatSettings) => boolean): void {
	for (const name of typeof names === "string" ? [names] : names) registerFormat(name, { createOutput, ...(canAppend && { canAppend }) });
}

/** Adds a format under its own name and under those `WithNames` and `WithNamesAndTypes`. */
function addWithLines(names: readonly string[], create: CreatorWithLines, canAppend?: (settings: FormatSettings) => boolean): void {
	for (const [ending, lines] of [
		["", { names: false, types: false }],
		["WithNames", { names: true, types: false }],
		["WithNamesAndTypes", { names: true, types: true }],
	] as const) {
		add(
			names.map((name) => name + ending),
			(header, settings) => create(header, settings, lines),
			canAppend,
		);
	}
}

/** The same format without colors. */
const withoutColors =
	(create: Creator): Creator =>
	(header, settings) =>
		create(header, changeFormatSettings(settings, { pretty: { color: false } }));

addWithLines(["TSV", "TabSeparated"], (header, settings, lines) => new TabSeparatedOutput(header, settings, lines));
addWithLines(
	["TSVRaw", "TabSeparatedRaw", "LineAsString"],
	(header, settings, lines) => new TabSeparatedOutput(header, settings, lines, true),
);
addWithLines(["CSV"], (header, settings, lines) => new CsvOutput(header, settings, lines));
addWithLines(
	["CustomSeparated"],
	(header, settings, lines) => new CustomSeparatedOutput(header, settings, lines),
	({ custom }) => custom.resultAfter === "",
);
addWithLines(["RowBinary"], (header, settings, lines) => new RowBinaryOutput(header, settings, lines));
addWithLines(["JSONCompactEachRow"], (header, settings, lines) => new JsonCompactEachRowOutput(header, settings, lines, false));
addWithLines(["JSONCompactStringsEachRow"], (header, settings, lines) => new JsonCompactEachRowOutput(header, settings, lines, true));

add("TSKV", (header, settings) => new TskvOutput(header, settings));
add("Values", (header, settings) => new ValuesOutput(header, settings));
add("Null", (header, settings) => new NullOutput(header, settings));
add("RawBLOB", (header, settings) => new RawBlobOutput(header, settings));
add("Vertical", (header, settings) => new VerticalOutput(header, settings));
add("Markdown", (header, settings) => new MarkdownOutput(header, settings));
add("XML", (header, settings) => new XmlOutput(header, settings), never);
add("ODBCDriver2", (header, settings) => new OdbcOutput(header, settings));
add("PostgreSQLWire", (header, settings) => new PostgresOutput(header, settings));
add("Native", (header, settings) => new NativeOutput(header, settings));
add("Template", (header, settings) => new TemplateOutput(header, settings));

add("JSON", (header, settings) => new JsonOutput(header, settings, false), never);
add("JSONStrings", (header, settings) => new JsonOutput(header, settings, true), never);
add("JSONCompact", (header, settings) => new JsonCompactOutput(header, settings, false));
add("JSONCompactStrings", (header, settings) => new JsonCompactOutput(header, settings, true));
add(["JSONEachRow", "JSONLines", "NDJSON"], (header, settings) => new JsonEachRowOutput(header, settings, false));
add("JSONStringsEachRow", (header, settings) => new JsonEachRowOutput(header, settings, true));
add(["PrettyJSONEachRow", "PrettyJSONLines", "PrettyNDJSON"], (header, settings) => new JsonEachRowOutput(header, settings, false, true));
add("JSONEachRowWithProgress", (header, settings) => new JsonEachRowWithProgressOutput(header, settings, false));
add("JSONStringsEachRowWithProgress", (header, settings) => new JsonEachRowWithProgressOutput(header, settings, true));
add("JSONObjectEachRow", (header, settings) => new JsonObjectEachRowOutput(header, settings), never);
add("JSONColumns", (header, settings) => new JsonColumnsOutput(header, settings));
add("JSONCompactColumns", (header, settings) => new JsonCompactColumnsOutput(header, settings));
add("JSONColumnsWithMetadata", (header, settings) => new JsonColumnsWithMetadataOutput(header, settings), never);
add(["OpenSearch", "ElasticSearch"], (header, settings) => new SearchOutput(header, settings));

const pretty: Creator = (header, settings) => new PrettyGridOutput(header, settings);
const compact: Creator = (header, settings) => new PrettyCompactOutput(header, settings);
const space: Creator = (header, settings) => new PrettySpaceOutput(header, settings);
add("Pretty", pretty);
add("PrettyNoEscapes", withoutColors(pretty));
add("PrettyCompact", compact);
add("PrettyCompactNoEscapes", withoutColors(compact));
add("PrettyCompactMonoBlock", (header, settings) => new PrettyCompactOutput(header, settings, true));
add("PrettySpace", space);
add("PrettySpaceNoEscapes", withoutColors(space));
