import { stringToBytes } from "../common/bstr.ts";
import type { ByteReader, ByteWriter } from "../common/bytes.ts";
import { DbError } from "../common/errors.ts";
import type { EscapingRule, FormatSettings, TextMode } from "../serialization/index.ts";
import { readJsonField, readQuotedField, readTsvField, skipJsonField } from "../serialization/read-field.ts";
import { type Piece, readCsvString, readEscaped, readJsonString, readQuoted, readUntilTab } from "../serialization/read-text.ts";
import { writeCsvString, writeEscaped, writeJsonString, writeQuoted, writeXmlText } from "../serialization/write-text.ts";

const modes: Readonly<Record<EscapingRule, TextMode | undefined>> = {
	None: undefined,
	Escaped: "escaped",
	Quoted: "quoted",
	CSV: "csv",
	JSON: "json",
	XML: "xml",
	Raw: "raw",
};

/** Finds a rule by its name. */
export function findEscapingRule(name: string): EscapingRule {
	if (name === "") return "None";
	if (Object.hasOwn(modes, name)) return name as EscapingRule;
	throw new DbError("BAD_ARGUMENTS", `Unknown escaping rule "${name}"`);
}

/** How values are written under a rule. */
export function modeOfRule(rule: EscapingRule): TextMode {
	const mode = modes[rule];
	if (!mode) throw new DbError("BAD_ARGUMENTS", "Cannot serialize field with None escaping rule");
	return mode;
}

/** Writes a name or other text under a rule. */
export function writeStringByRule(output: ByteWriter, text: string, rule: EscapingRule, settings: FormatSettings): void {
	const bytes = stringToBytes(text);
	switch (rule) {
		case "Quoted":
			writeQuoted(output, bytes);
			break;
		case "JSON":
			writeJsonString(output, bytes, 0, bytes.length, settings.json.escapeSlashes);
			break;
		case "Raw":
			output.append(bytes);
			break;
		case "CSV":
			writeCsvString(output, bytes);
			break;
		case "Escaped":
			writeEscaped(output, bytes);
			break;
		case "XML":
			writeXmlText(output, bytes);
			break;
		default:
			throw new DbError("BAD_ARGUMENTS", "Cannot serialize string with None escaping rule");
	}
}

function readByRule(input: ByteReader, rule: EscapingRule, settings: FormatSettings, asText: boolean): string {
	const { csv, json } = settings;
	let piece: Piece | undefined;
	switch (rule) {
		case "Quoted":
			piece = asText ? readQuoted(input) : readQuotedField(input);
			break;
		case "JSON":
			piece = asText ? readJsonString(input, json) : readJsonField(input, json);
			break;
		case "Raw":
			piece = readUntilTab(input);
			break;
		case "CSV":
			piece = readCsvString(input, csv, !asText);
			break;
		case "Escaped":
			piece = asText ? readEscaped(input) : readTsvField(input);
			break;
		default:
			throw new DbError("BAD_ARGUMENTS", `Cannot read value with ${rule} escaping rule`);
	}
	return piece!.toString();
}

/** Reads text, for example a name, without what a rule puts around it. */
export function readStringByRule(input: ByteReader, rule: EscapingRule, settings: FormatSettings): string {
	return readByRule(input, rule, settings, true);
}

/** Reads a field as it stands there. */
export function readFieldByRule(input: ByteReader, rule: EscapingRule, settings: FormatSettings): string {
	return readByRule(input, rule, settings, false);
}

/** Reads text, or a field as it is if it is not text. */
export function readStringOrFieldByRule(input: ByteReader, rule: EscapingRule, settings: FormatSettings): string {
	const quote = rule === "Quoted" ? 39 : rule === "JSON" ? 34 : -1;
	return readByRule(input, rule, settings, quote < 0 || input.atEnd || input.peek() === quote);
}

export function skipFieldByRule(input: ByteReader, rule: EscapingRule, settings: FormatSettings): void {
	if (rule === "Quoted") readQuotedField(input);
	else if (rule === "CSV") readCsvString(input, settings.csv);
	else if (rule === "JSON") skipJsonField(input, "<SKIPPED COLUMN>", settings.json);
	else if (rule === "Raw") readUntilTab(input);
	else readEscaped(input);
}
