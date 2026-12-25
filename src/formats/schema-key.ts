import type { ByteString } from "../common/bstr.ts";
import type { Settings } from "../common/settings.ts";
import type { EscapingRule, FormatSettings } from "../serialization/index.ts";
import { findEscapingRule } from "./escaping-rules.ts";
import { TemplateString } from "./template-string.ts";

/** Which settings the columns that are found in data depend on, as `system.schema_inference_cache` shows them. */

/** What stands in front of a value, and the setting it comes from. */
type Facts = Readonly<Record<string, string | boolean>>;

const common: Facts = {
	schema_inference_hints: "schema_inference_hints",
	try_infer_integers: "input_format_try_infer_integers",
	try_infer_dates: "input_format_try_infer_dates",
	try_infer_datetimes: "input_format_try_infer_datetimes",
	max_rows_to_read_for_schema_inference: "input_format_max_rows_to_read_for_schema_inference",
};

const escaped: Facts = {
	use_best_effort_in_schema_inference: "input_format_tsv_use_best_effort_in_schema_inference",
	bool_true_representation: "bool_true_representation",
	bool_false_representation: "bool_false_representation",
	null_representation: "format_tsv_null_representation",
};

/** Those that are always the same have their value here. */
const byRule: Partial<Record<EscapingRule, Facts>> = {
	Escaped: escaped,
	Raw: escaped,
	CSV: {
		...escaped,
		null_representation: "format_csv_null_representation",
		delimiter: "format_csv_delimiter",
		tuple_delimiter: "format_csv_delimiter",
	},
	JSON: {
		try_infer_numbers_from_strings: "input_format_json_try_infer_numbers_from_strings",
		read_bools_as_numbers: "input_format_json_read_bools_as_numbers",
		read_bools_as_strings: true,
		read_objects_as_strings: "input_format_json_read_objects_as_strings",
		read_numbers_as_strings: "input_format_json_read_numbers_as_strings",
		read_arrays_as_strings: true,
		try_infer_objects_as_tuples: "input_format_json_try_infer_named_tuples_from_objects",
		infer_incomplete_types_as_strings: "input_format_json_infer_incomplete_types_as_strings",
		use_string_type_for_ambiguous_paths_in_named_tuples_inference_from_objects:
			"input_format_json_use_string_type_for_ambiguous_paths_in_named_tuples_inference_from_objects",
	},
};

const columnNames: Facts = { column_names_for_schema_inference: "column_names_for_schema_inference" };

const isFlag = /^input_format_(?!max_rows)/;

function show(facts: Facts, settings: Settings): ByteString {
	const valueOf = (from: string | boolean): string => {
		if (typeof from === "boolean") return String(from);
		return isFlag.test(from) ? String(settings.bool(from)) : settings.string(from);
	};
	return Object.entries(facts)
		.map(([name, from]) => `${name}=${valueOf(from)}`)
		.join(", ");
}

const customFacts: Facts = Object.fromEntries(
	["result_before", "row_before", "field", "row_after", "row_between", "result_after"].map((name) => [
		`${name}_delimiter`,
		`format_custom_${name}_delimiter`,
	]),
);

type Describe = (settings: Settings, all: FormatSettings) => ByteString;

const ofRule = (rule: EscapingRule, ...more: readonly Facts[]): Describe => {
	const facts = Object.assign({}, common, byRule[rule], ...more);
	return (settings) => show(facts, settings);
};

/** Formats of rows without names in them get the names from a setting, or from the first row. */
const namesOrHeader = (detects: string): Facts => ({ ...columnNames, try_detect_header: detects });

/** By the names of the formats without `WithNames` and `WithNamesAndTypes`. */
const families: readonly (readonly [names: readonly string[], rule: EscapingRule, unnamed: Facts])[] = [
	[["CSV"], "CSV", namesOrHeader("input_format_csv_detect_header")],
	[["TSV", "TabSeparated"], "Escaped", namesOrHeader("input_format_tsv_detect_header")],
	[["TSVRaw", "TabSeparatedRaw"], "Raw", namesOrHeader("input_format_tsv_detect_header")],
	[["JSONCompactEachRow", "JSONCompactStringsEachRow"], "JSON", columnNames],
];

const describers = new Map<string, Describe>();
for (const [names, rule, unnamed] of families) {
	for (const name of names) {
		describers.set(name, ofRule(rule, unnamed));
		for (const ending of ["WithNames", "WithNamesAndTypes"]) describers.set(name + ending, ofRule(rule));
	}
}
for (const name of ["JSONEachRow", "JSONLines", "NDJSON", "JSONStringsEachRow", "JSONColumns"]) describers.set(name, ofRule("JSON"));
describers.set("JSONCompactColumns", ofRule("JSON", columnNames));
describers.set(
	"JSONObjectEachRow",
	ofRule("JSON", { format_json_object_each_row_column_for_object_name: "format_json_object_each_row_column_for_object_name" }),
);
describers.set("TSKV", ofRule("Escaped"));
describers.set("Values", ofRule("Quoted"));
for (const name of ["Protobuf", "ProtobufSingle", "ProtobufList"]) {
	describers.set(name, (settings) => `format_schema=${settings.string("format_schema")}`);
}
describers.set("Regexp", (settings, all) =>
	ofRule(findEscapingRule(settings.string("format_regexp_escaping_rule")), { regexp: "format_regexp" })(settings, all),
);
for (const name of ["CustomSeparated", "CustomSeparatedIgnoreSpaces"]) {
	for (const ending of ["", "WithNames", "WithNamesAndTypes"]) {
		const more = { ...(ending === "" && namesOrHeader("input_format_custom_detect_header")), ...customFacts };
		describers.set(name + ending, (settings, all) =>
			ofRule(findEscapingRule(settings.string("format_custom_escaping_rule")), more)(settings, all),
		);
	}
}
for (const name of ["Template", "TemplateIgnoreSpaces"]) {
	describers.set(name, (settings, all) => {
		const own = {
			row_format: "format_template_row",
			resultset_format: "format_template_resultset",
			row_between_delimiter: "format_template_rows_between_delimiter",
		};
		const rule = ofRule(findEscapingRule(settings.string("format_regexp_escaping_rule")))(settings, all);
		let columns = 0;
		const { rules } = TemplateString.fromFile(settings.string("format_template_row"), all, () => columns++, false);
		return [show(own, settings), ...Array.from(new Set(rules), () => rule)].join(", ");
	});
}

/** The settings that matter for the columns of data in a format; empty if none do. */
export function schemaKey(format: string, settings: FormatSettings): ByteString {
	return describers.get(format)?.(settings.settings, settings) ?? "";
}
