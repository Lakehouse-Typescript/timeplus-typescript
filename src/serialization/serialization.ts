import type { Column, ColumnBuilder } from "../columns/index.ts";
import type { ByteReader, ByteWriter } from "../common/bytes.ts";
import type { DataType } from "../types/index.ts";
import type { FormatSettings } from "./format-settings.ts";

/** One step on the way from a column to one of its streams, such as "elements of the array". */
export interface Substream {
	readonly kind:
		| "array_elements"
		| "array_sizes"
		| "nullable_elements"
		| "null_map"
		| "tuple_element"
		| "dictionary_keys"
		| "dictionary_indexes"
		| "sparse_elements"
		| "sparse_offsets"
		| "variant_discriminators"
		| "variant_elements"
		| "variant_element"
		| "variant_offsets"
		| "dynamic_data"
		| "dynamic_structure"
		| "object_data"
		| "object_typed_path"
		| "object_dynamic_path"
		| "object_shared_data"
		| "object_structure"
		| "regular";
	/** Name of a tuple element, a variant or a path. */
	readonly name?: string;
}

export type SubstreamPath = readonly Substream[];

/** Finds the bytes of a stream. The native format has one for all; column files have one each. Undefined skips the stream. */
export interface BulkWriteOptions {
	stream(path: SubstreamPath): ByteWriter | undefined;
	readonly format: FormatSettings;
	/** Written for the native format and not for column files. */
	readonly native: boolean;
	/** `low_cardinality_max_dictionary_size`; 0 means no limit. */
	readonly dictionaryLimit?: number;
	readonly singleDictionary?: boolean;
	/** Where statistics of json and dynamic columns go. */
	readonly statistics?: "none" | "prefix" | "suffix";
	readonly compactDiscriminators?: boolean;
	readonly objectVersion1?: boolean;
}

export interface BulkReadOptions {
	stream(path: SubstreamPath): ByteReader | undefined;
	readonly format: FormatSettings;
	readonly native: boolean;
	/** False if reading goes on at the start of a granule and not where the last read ended. */
	readonly continuous?: boolean;
	readonly readStatistics?: boolean;
}

/** How a value stands in text: `escaped` as in TSV, `quoted` as in SQL, and `plain` as in a string made of the value. */
export type TextMode = "plain" | "escaped" | "quoted" | "csv" | "json" | "xml" | "raw" | "markdown";

/** Values of one type as bytes and as text. Columns are never constant. */
export interface Serialization {
	readonly type: DataType;

	/** Calls `visit` with the path of each stream that a column has. A column is needed for json and dynamic. */
	streams(path: SubstreamPath, visit: (path: SubstreamPath) => void, column?: Column): void;
	/** Writes what comes before the first rows of a column, and gives the state for the calls that follow. */
	writePrefix(column: Column, path: SubstreamPath, options: BulkWriteOptions): unknown;
	writeBulk(column: Column, start: number, end: number, path: SubstreamPath, options: BulkWriteOptions, state: unknown): void;
	writeSuffix(path: SubstreamPath, options: BulkWriteOptions, state: unknown): void;
	readPrefix(path: SubstreamPath, options: BulkReadOptions): unknown;
	/** Reads up to `rows` rows; fewer if the streams end. */
	readBulk(rows: number, path: SubstreamPath, options: BulkReadOptions, state: unknown): Column;

	/** One value in the form of `RowBinary`, which is also that of states of aggregate functions. */
	writeBinary(column: Column, row: number, output: ByteWriter, settings: FormatSettings): void;
	readBinary(input: ByteReader, output: ColumnBuilder, settings: FormatSettings): void;

	writeText(mode: TextMode, column: Column, row: number, output: ByteWriter, settings: FormatSettings): void;
	/** Writes a value for `JSON` formats that put parts of values on lines of their own. */
	writeJsonPretty(column: Column, row: number, output: ByteWriter, settings: FormatSettings, indent: number): void;
	/** Reads one value and stops behind it. `plain` takes all of the input. Appends nothing if it throws. */
	readText(mode: TextMode, input: ByteReader, output: ColumnBuilder, settings: FormatSettings): void;
	/** Like {@link readText}, but returns false where that throws. The position of `input` is then anywhere. */
	tryReadText(mode: TextMode, input: ByteReader, output: ColumnBuilder, settings: FormatSettings): boolean;
}
