import { stringToBytes } from "../common/bstr.ts";
import type { ByteWriter } from "../common/bytes.ts";
import { DbError } from "../common/errors.ts";
import type { EscapingRule, FormatSettings, TextMode } from "../serialization/index.ts";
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
