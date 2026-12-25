import type { Settings } from "../common/settings.ts";

/** How the text of one value is written inside of formats that let the user choose. */
export type EscapingRule = "None" | "Escaped" | "Quoted" | "CSV" | "JSON" | "XML" | "Raw";

type Reader<T> = (settings: Settings) => T;

const flag =
	(name: string): Reader<boolean> =>
	(settings) =>
		settings.bool(name);
const number =
	(name: string): Reader<number> =>
	(settings) =>
		settings.number(name);
const text =
	(name: string): Reader<string> =>
	(settings) =>
		settings.string(name);
/** The code of a setting that is one character. */
const byte =
	(name: string): Reader<number> =>
	(settings) =>
		settings.string(name).charCodeAt(0) || 0;
const choice =
	<T extends string>(name: string): Reader<T> =>
	(settings) =>
		settings.string(name) as T;
/** For what no setting changes; some formats do. */
const fixed =
	<T>(value: T): Reader<T> =>
	() =>
		value;

const escapingRules: Record<string, EscapingRule> = {
	none: "None",
	escaped: "Escaped",
	quoted: "Quoted",
	csv: "CSV",
	json: "JSON",
	xml: "XML",
	raw: "Raw",
};

const escapingRule =
	(name: string): Reader<EscapingRule> =>
	(settings) =>
		escapingRules[settings.string(name).toLowerCase()] ?? "Escaped";

const general = {
	enableStreaming: flag("output_format_enable_streaming"),
	skipUnknownFields: flag("input_format_skip_unknown_fields"),
	ignoreParsingErrors: flag("input_format_ignore_parsing_errors"),
	withNamesUseHeader: flag("input_format_with_names_use_header"),
	withTypesUseHeader: flag("input_format_with_types_use_header"),
	writeStatistics: flag("output_format_write_statistics"),
	importNestedJson: flag("input_format_import_nested_json"),
	/** Reading a null into a column that cannot hold it gives the default value. */
	nullAsDefault: flag("input_format_null_as_default"),
	decimalTrailingZeros: flag("output_format_decimal_trailing_zeros"),
	defaultsForOmittedFields: flag("input_format_defaults_for_omitted_fields"),
	maxInsertBlockSize: number("max_insert_block_size"),
	maxRowsForSchemaInference: number("input_format_max_rows_to_read_for_schema_inference"),
	columnNamesForSchemaInference: text("column_names_for_schema_inference"),
	schemaInferenceHints: text("schema_inference_hints"),
	schemaInferenceMakeColumnsNullable: number("schema_inference_make_columns_nullable"),
	schemaInferenceMakeJsonColumnsNullable: flag("schema_inference_make_json_columns_nullable"),
	tryInferIntegers: flag("input_format_try_infer_integers"),
	tryInferDates: flag("input_format_try_infer_dates"),
	tryInferDatetimes: flag("input_format_try_infer_datetimes"),
	tryInferExponentFloats: flag("input_format_try_infer_exponent_floats"),
	tryInferVariant: flag("input_format_try_infer_variants"),
	clickhouseCompatible: flag("is_clickhouse_compatible"),
	preciseFloatParsing: flag("precise_float_parsing"),
	/** `VALUES` reads floats exactly if the setting is not given. */
	preciseFloatsInValues: (settings: Settings) => !settings.isChanged("precise_float_parsing") || settings.bool("precise_float_parsing"),
	dateTimeInput: choice<"basic" | "best_effort" | "best_effort_us">("date_time_input_format"),
	dateTimeOutput: choice<"simple" | "iso" | "unix_timestamp">("date_time_output_format"),
	allowErrors: number("input_format_allow_errors_num"),
	parallelParsing: flag("input_format_parallel_parsing"),
	allowErrorsRatio: number("input_format_allow_errors_ratio"),
	maxParserDepth: number("max_parser_depth"),
	boolTrue: text("bool_true_representation"),
	boolFalse: text("bool_false_representation"),
	/** Revision of the client that gets the native format; 0 if it is not known. */
	clientRevision: fixed(0),
	/** Output goes to a terminal: Pretty formats use colors and progress is drawn. */
	terminal: fixed(false),
};

const binary = {
	maxStringSize: number("format_binary_max_string_size"),
	maxArraySize: number("format_binary_max_array_size"),
	encodeTypes: flag("output_format_binary_encode_types_in_binary_format"),
	decodeTypes: flag("input_format_binary_decode_types_in_binary_format"),
	writeJsonAsString: flag("output_format_binary_write_json_as_string"),
	readJsonAsString: flag("input_format_binary_read_json_as_string"),
};

const native = {
	allowTypesConversion: flag("input_format_native_allow_types_conversion"),
	encodeTypes: flag("output_format_native_encode_types_in_binary_format"),
	decodeTypes: flag("input_format_native_decode_types_in_binary_format"),
	writeJsonAsString: flag("output_format_native_write_json_as_string"),
};

const csv = {
	delimiter: byte("format_csv_delimiter"),
	tupleDelimiter: byte("format_csv_delimiter"),
	/** Set by CustomSeparated: a delimiter that may be longer than one character. */
	customDelimiter: fixed(""),
	allowSingleQuotes: flag("format_csv_allow_single_quotes"),
	allowDoubleQuotes: flag("format_csv_allow_double_quotes"),
	serializeTupleIntoSeparateColumns: fixed(true),
	deserializeSeparateColumnsIntoTuple: fixed(true),
	emptyAsDefault: flag("input_format_csv_empty_as_default"),
	crlf: flag("output_format_csv_crlf_end_of_line"),
	allowCr: flag("input_format_csv_allow_cr_end_of_line"),
	enumAsNumber: flag("input_format_csv_enum_as_number"),
	arraysAsNestedCsv: flag("input_format_csv_arrays_as_nested_csv"),
	nullText: text("format_csv_null_representation"),
	bestEffortInference: flag("input_format_csv_use_best_effort_in_schema_inference"),
	skipFirstLines: number("input_format_csv_skip_first_lines"),
	detectHeader: flag("input_format_csv_detect_header"),
	skipTrailingEmptyLines: flag("input_format_csv_skip_trailing_empty_lines"),
	trimWhitespaces: flag("input_format_csv_trim_whitespaces"),
	allowWhitespaceDelimiter: flag("input_format_csv_allow_whitespace_or_tab_as_delimiter"),
	allowVariableColumns: flag("input_format_csv_allow_variable_number_of_columns"),
	defaultOnBadValues: flag("input_format_csv_use_default_on_bad_values"),
	inferNumbersFromStrings: flag("input_format_csv_try_infer_numbers_from_strings"),
	inferStringsFromQuotedTuples: flag("input_format_csv_try_infer_strings_from_quoted_tuples"),
};

const tsv = {
	emptyAsDefault: flag("input_format_tsv_empty_as_default"),
	crlf: flag("output_format_tsv_crlf_end_of_line"),
	crlfInput: flag("input_format_tsv_crlf_end_of_line"),
	nullText: text("format_tsv_null_representation"),
	enumAsNumber: flag("input_format_tsv_enum_as_number"),
	bestEffortInference: flag("input_format_tsv_use_best_effort_in_schema_inference"),
	skipFirstLines: number("input_format_tsv_skip_first_lines"),
	detectHeader: flag("input_format_tsv_detect_header"),
	skipTrailingEmptyLines: flag("input_format_tsv_skip_trailing_empty_lines"),
	allowVariableColumns: flag("input_format_tsv_allow_variable_number_of_columns"),
};

const custom = {
	escapingRule: escapingRule("format_custom_escaping_rule"),
	fieldDelimiter: text("format_custom_field_delimiter"),
	resultBefore: text("format_custom_result_before_delimiter"),
	resultAfter: text("format_custom_result_after_delimiter"),
	rowBefore: text("format_custom_row_before_delimiter"),
	rowAfter: text("format_custom_row_after_delimiter"),
	rowBetween: text("format_custom_row_between_delimiter"),
	detectHeader: flag("input_format_custom_detect_header"),
	skipTrailingEmptyLines: flag("input_format_custom_skip_trailing_empty_lines"),
	allowVariableColumns: flag("input_format_custom_allow_variable_number_of_columns"),
};

const json = {
	/** Which parser reads values of type `json`: the strict one, or the tolerant one. */
	strictParser: flag("allow_simdjson"),
	maxDepth: fixed(1000),
	arrayOfRows: flag("output_format_json_array_of_rows"),
	quoteIntegers: flag("output_format_json_quote_64bit_integers"),
	quoteFloats: flag("output_format_json_quote_64bit_floats"),
	quoteDenormals: flag("output_format_json_quote_denormals"),
	quoteDecimals: flag("output_format_json_quote_decimals"),
	escapeSlashes: flag("output_format_json_escape_forward_slashes"),
	validateUtf8: flag("output_format_json_validate_utf8"),
	prettyPrint: flag("output_format_json_pretty_print"),
	/** One step of indentation. */
	prettyIndent: fixed("    " as string),
	/** `JSONStrings…`: every value is a string. */
	valuesAsStrings: fixed(false),
	/** Errors in the middle of a result are written as a part of the document. */
	validOutputOnException: fixed(false),
	writeNamedTuplesAsObjects: flag("output_format_json_named_tuples_as_objects"),
	skipNullsInNamedTuples: flag("output_format_json_skip_null_value_in_named_tuples"),
	readNamedTuplesAsObjects: flag("input_format_json_named_tuples_as_objects"),
	stringForAmbiguousPaths: flag("input_format_json_use_string_type_for_ambiguous_paths_in_named_tuples_inference_from_objects"),
	defaultsForMissingInNamedTuple: flag("input_format_json_defaults_for_missing_elements_in_named_tuple"),
	ignoreUnknownInNamedTuple: flag("input_format_json_ignore_unknown_keys_in_named_tuple"),
	readBoolsAsNumbers: flag("input_format_json_read_bools_as_numbers"),
	readBoolsAsStrings: fixed(true),
	readNumbersAsStrings: flag("input_format_json_read_numbers_as_strings"),
	readObjectsAsStrings: flag("input_format_json_read_objects_as_strings"),
	readArraysAsStrings: fixed(true),
	emptyAsDefault: fixed(false),
	inferNumbersFromStrings: flag("input_format_json_try_infer_numbers_from_strings"),
	inferObjectsAsTuples: flag("input_format_json_try_infer_named_tuples_from_objects"),
	inferIncompleteAsStrings: flag("input_format_json_infer_incomplete_types_as_strings"),
	validateTypesFromMetadata: flag("input_format_json_validate_types_from_metadata"),
	allowJsonType: flag("allow_experimental_json_type"),
	compactAllowVariableColumns: flag("input_format_json_compact_allow_variable_number_of_columns"),
	throwOnBadEscape: flag("input_format_json_throw_on_bad_escape_sequence"),
	ignoreUnnecessaryFields: flag("input_format_json_ignore_unnecessary_fields"),
	skipDuplicatedPaths: flag("type_json_skip_duplicated_paths"),
	columnForObjectName: text("format_json_object_each_row_column_for_object_name"),
};

const pretty = {
	maxRows: number("output_format_pretty_max_rows"),
	maxColumnPadWidth: number("output_format_pretty_max_column_pad_width"),
	maxValueWidth: number("output_format_pretty_max_value_width"),
	highlightDigitGroups: flag("output_format_pretty_highlight_digit_groups"),
	color: flag("output_format_pretty_color"),
	rowNumbers: flag("output_format_pretty_row_numbers"),
	largeNumberTipThreshold: number("output_format_pretty_single_large_number_tip_threshold"),
	footerColumnNames: flag("output_format_pretty_display_footer_column_names"),
	footerColumnNamesMinRows: number("output_format_pretty_display_footer_column_names_min_rows"),
	ascii: (settings: Settings): boolean => settings.string("output_format_pretty_grid_charset") === "ASCII",
};

const values = {
	interpretExpressions: flag("input_format_values_interpret_expressions"),
	deduceTemplates: flag("input_format_values_deduce_templates_of_expressions"),
	accurateLiterals: flag("input_format_values_accurate_types_of_literals"),
};

const regexp = {
	pattern: text("format_regexp"),
	escapingRule: escapingRule("format_regexp_escaping_rule"),
	skipUnmatched: flag("format_regexp_skip_unmatched"),
};

const template = {
	resultset: text("format_template_resultset"),
	row: text("format_template_row"),
	rowsBetween: text("format_template_rows_between_delimiter"),
	resultsetFormat: text("format_template_resultset_format"),
	rowFormat: text("format_template_row_format"),
};

const schema = {
	formatSchema: text("format_schema"),
	outputFormatSchema: text("output_format_schema"),
};

const rawstore = {
	timeExtractionType: text("rawstore_time_extraction_type"),
	timeExtractionRule: text("rawstore_time_extraction_rule"),
};

const search = {
	indexColumn: text("output_format_opensearch_index_column"),
	idColumn: text("output_format_opensearch_id_column"),
	includeIndexColumn: flag("output_format_opensearch_include_index_column_in_document"),
	includeIdColumn: flag("output_format_opensearch_include_id_column_in_document"),
};

const xml = { validOutputOnException: fixed(false) };

const parquet = {
	ignoresCase: flag("input_format_parquet_case_insensitive_column_matching"),
	allowsMissing: flag("input_format_parquet_allow_missing_columns"),
	/** Schema inference leaves out columns of types that cannot be read. */
	skipsUnsupported: flag("input_format_parquet_skip_columns_with_unsupported_types_in_schema_inference"),
	maxBlockSize: number("input_format_parquet_max_block_size"),
	rowGroupRows: number("output_format_parquet_row_group_size"),
	rowGroupBytes: number("output_format_parquet_row_group_size_bytes"),
	stringAsString: flag("output_format_parquet_string_as_string"),
	fixedStringAsFixedBytes: flag("output_format_parquet_fixed_string_as_fixed_byte_array"),
	version: choice<"1.0" | "2.4" | "2.6" | "2.latest">("output_format_parquet_version"),
	compression: choice<"none" | "snappy" | "lz4" | "gzip" | "zstd" | "brotli">("output_format_parquet_compression_method"),
	compliantNestedTypes: flag("output_format_parquet_compliant_nested_types"),
	useCustomEncoder: flag("output_format_parquet_use_custom_encoder"),
	parallelEncoding: flag("output_format_parquet_parallel_encoding"),
	dataPageSize: number("output_format_parquet_data_page_size"),
	batchSize: number("output_format_parquet_batch_size"),
	/** Numbers for the fields, by their paths as `fieldIds` of Iceberg gives them. */
	fieldIds: fixed<ReadonlyMap<string, number> | undefined>(undefined),
};

const arrow = {
	ignoresCase: flag("input_format_arrow_case_insensitive_column_matching"),
	allowsMissing: flag("input_format_arrow_allow_missing_columns"),
	skipsUnsupported: flag("input_format_arrow_skip_columns_with_unsupported_types_in_schema_inference"),
	lowCardinalityAsDictionary: flag("output_format_arrow_low_cardinality_as_dictionary"),
	signedIndexes: flag("output_format_arrow_use_signed_indexes_for_dictionary"),
	longIndexes: flag("output_format_arrow_use_64_bit_indexes_for_dictionary"),
	stringAsString: flag("output_format_arrow_string_as_string"),
	fixedStringAsFixedBytes: flag("output_format_arrow_fixed_string_as_fixed_byte_array"),
	compression: choice<"none" | "lz4_frame" | "zstd">("output_format_arrow_compression_method"),
};

const orc = {
	ignoresCase: flag("input_format_orc_case_insensitive_column_matching"),
	allowsMissing: flag("input_format_orc_allow_missing_columns"),
	skipsUnsupported: flag("input_format_orc_skip_columns_with_unsupported_types_in_schema_inference"),
	rowBatchSize: number("input_format_orc_row_batch_size"),
	stringAsString: flag("output_format_orc_string_as_string"),
	compression: choice<"none" | "snappy" | "lz4" | "zlib" | "zstd">("output_format_orc_compression_method"),
};

const avro = {
	allowsMissing: flag("input_format_avro_allow_missing_fields"),
	nullIsDefault: flag("input_format_avro_null_as_default"),
	registryUrl: text("format_avro_schema_registry_url"),
	codec: text("output_format_avro_codec"),
	syncInterval: number("output_format_avro_sync_interval"),
	stringColumns: text("output_format_avro_string_column_pattern"),
	rowsInFile: number("output_format_avro_rows_in_file"),
};

const protobuf = {
	usesOwnSchema: flag("format_protobuf_use_autogenerated_schema"),
	skipsUnsupported: flag("input_format_protobuf_skip_fields_with_unsupported_types_in_schema_inference"),
	collapsesMapEntries: flag("input_format_protobuf_collapse_schema_registry_map_entry"),
	flattensWrappers: flag("input_format_protobuf_flatten_google_wrappers"),
	writesWrappers: flag("output_format_protobuf_nullables_with_google_wrappers"),
	/** ProtobufSingle puts rows behind one another with nothing in between; external streams and tables set it. */
	allowsManyRows: fixed<boolean>(false),
};

const registry = {
	url: text("kafka_schema_registry_url"),
	credentials: text("kafka_schema_registry_credentials"),
	privateKeyFile: text("kafka_schema_registry_private_key_file"),
	certificateFile: text("kafka_schema_registry_cert_file"),
	authorityLocation: text("kafka_schema_registry_ca_location"),
	skipsCertificateCheck: flag("kafka_schema_registry_skip_cert_check"),
	/** Schemas are fetched again, even if they are known. */
	refreshes: flag("force_refresh_schema"),
	/** Whose newest schema is used for writing; external streams set it. */
	subject: fixed<string>(""),
	/** Messages with another schema than that of the subject are left out. */
	hasOneSchema: fixed<boolean>(false),
};

const sections = {
	binary,
	native,
	csv,
	tsv,
	custom,
	json,
	pretty,
	values,
	regexp,
	template,
	schema,
	rawstore,
	search,
	xml,
	parquet,
	arrow,
	orc,
	avro,
	protobuf,
	registry,
};

type Read<T> = { readonly [K in keyof T]: T[K] extends Reader<infer V> ? V : never };
type Sections = { readonly [K in keyof typeof sections]: Read<(typeof sections)[K]> };

/** How values are written and read; comes from the settings of the query. */
export interface FormatSettings extends Read<typeof general>, Sections {
	/** All settings of the query, for formats that need others. */
	readonly settings: Settings;
}

function read<T extends Record<string, Reader<unknown>>>(readers: T, settings: Settings): Read<T> {
	const result: Record<string, unknown> = {};
	for (const name in readers) result[name] = readers[name]!(settings);
	return result as Read<T>;
}

export function formatSettingsFrom(settings: Settings): FormatSettings {
	const result: Record<string, unknown> = { ...read(general, settings), settings };
	for (const name in sections) result[name] = read(sections[name as keyof typeof sections], settings);
	return result as unknown as FormatSettings;
}

type Changes = { readonly [K in keyof FormatSettings]?: K extends keyof Sections ? Partial<Sections[K]> : FormatSettings[K] };

/** The same settings with some of them changed, for example `{ csv: { delimiter: 59 } }`. */
export function changeFormatSettings(settings: FormatSettings, changes: Changes): FormatSettings {
	const result: Record<string, unknown> = { ...settings };
	for (const [name, value] of Object.entries(changes)) {
		result[name] = name in sections ? { ...(result[name] as object), ...(value as object) } : value;
	}
	return result as unknown as FormatSettings;
}
