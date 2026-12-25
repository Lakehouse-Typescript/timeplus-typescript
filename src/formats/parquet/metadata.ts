import type { Kind, Struct } from "./thrift.ts";

/** The metadata of Parquet files, as `parquet.thrift` has them. The fields stand in the order of their numbers. */

const listOf = <K extends Kind>(list: K): { readonly list: K } => ({ list });
const structOf = <const F>(struct: F): { readonly struct: F } => ({ struct });
const none = structOf({});

export const physicalTypes = ["BOOLEAN", "INT32", "INT64", "INT96", "FLOAT", "DOUBLE", "BYTE_ARRAY", "FIXED_LEN_BYTE_ARRAY"] as const;
export type PhysicalType = (typeof physicalTypes)[number];

export const convertedTypes = [
	"UTF8",
	"MAP",
	"MAP_KEY_VALUE",
	"LIST",
	"ENUM",
	"DECIMAL",
	"DATE",
	"TIME_MILLIS",
	"TIME_MICROS",
	"TIMESTAMP_MILLIS",
	"TIMESTAMP_MICROS",
	"UINT_8",
	"UINT_16",
	"UINT_32",
	"UINT_64",
	"INT_8",
	"INT_16",
	"INT_32",
	"INT_64",
	"JSON",
	"BSON",
	"INTERVAL",
] as const;
export type ConvertedType = (typeof convertedTypes)[number];

export const REQUIRED = 0;
export const OPTIONAL = 1;
export const REPEATED = 2;

export const encodings = {
	PLAIN: 0,
	PLAIN_DICTIONARY: 2,
	RLE: 3,
	BIT_PACKED: 4,
	DELTA_BINARY_PACKED: 5,
	DELTA_LENGTH_BYTE_ARRAY: 6,
	DELTA_BYTE_ARRAY: 7,
	RLE_DICTIONARY: 8,
	BYTE_STREAM_SPLIT: 9,
} as const;

/** By their numbers. `LZ4` has the framing of Hadoop, or none; that can only be found out by trying. */
export const codecs = ["UNCOMPRESSED", "SNAPPY", "GZIP", "LZO", "BROTLI", "LZ4", "ZSTD", "LZ4_RAW"] as const;
export type Codec = (typeof codecs)[number];

export const DATA_PAGE = 0;
export const INDEX_PAGE = 1;
export const DICTIONARY_PAGE = 2;
export const DATA_PAGE_V2 = 3;

const statistics = {
	max: [1, "binary"],
	min: [2, "binary"],
	nullCount: [3, "i64"],
	distinctCount: [4, "i64"],
	maxValue: [5, "binary"],
	minValue: [6, "binary"],
} as const;

const timeUnit = { millis: [1, none], micros: [2, none], nanos: [3, none] } as const;
const timeType = { isAdjustedToUtc: [1, "bool", true], unit: [2, structOf(timeUnit), true] } as const;

const logicalType = {
	string: [1, none],
	map: [2, none],
	list: [3, none],
	enum: [4, none],
	decimal: [5, structOf({ scale: [1, "i32", true], precision: [2, "i32", true] } as const)],
	date: [6, none],
	time: [7, structOf(timeType)],
	timestamp: [8, structOf(timeType)],
	integer: [10, structOf({ bitWidth: [1, "i8", true], isSigned: [2, "bool", true] } as const)],
	unknown: [11, none],
	json: [12, none],
	bson: [13, none],
	uuid: [14, none],
	float16: [15, none],
} as const;

const schemaElement = {
	type: [1, "i32"],
	typeLength: [2, "i32"],
	repetition: [3, "i32"],
	name: [4, "text", true],
	childCount: [5, "i32"],
	convertedType: [6, "i32"],
	scale: [7, "i32"],
	precision: [8, "i32"],
	fieldId: [9, "i32"],
	logicalType: [10, structOf(logicalType)],
} as const;

const keyValue = { key: [1, "text", true], value: [2, "text"] } as const;

const columnMetadata = {
	type: [1, "i32", true],
	encodings: [2, listOf("i32"), true],
	path: [3, listOf("text"), true],
	codec: [4, "i32", true],
	valueCount: [5, "i64", true],
	uncompressedSize: [6, "i64", true],
	compressedSize: [7, "i64", true],
	keyValues: [8, listOf(structOf(keyValue))],
	dataPageOffset: [9, "i64", true],
	indexPageOffset: [10, "i64"],
	dictionaryPageOffset: [11, "i64"],
	statistics: [12, structOf(statistics)],
} as const;

const columnChunk = {
	filePath: [1, "text"],
	fileOffset: [2, "i64", true],
	metadata: [3, structOf(columnMetadata)],
} as const;

const rowGroup = {
	columns: [1, listOf(structOf(columnChunk)), true],
	byteSize: [2, "i64", true],
	rowCount: [3, "i64", true],
	fileOffset: [5, "i64"],
	compressedSize: [6, "i64"],
} as const;

export const fileMetadata = {
	version: [1, "i32", true],
	schema: [2, listOf(structOf(schemaElement)), true],
	rowCount: [3, "i64", true],
	rowGroups: [4, listOf(structOf(rowGroup)), true],
	keyValues: [5, listOf(structOf(keyValue))],
	createdBy: [6, "text"],
	columnOrders: [7, listOf(structOf({ typeOrder: [1, none] } as const))],
} as const;

const dataPageHeader = {
	valueCount: [1, "i32", true],
	encoding: [2, "i32", true],
	definitionEncoding: [3, "i32", true],
	repetitionEncoding: [4, "i32", true],
	statistics: [5, structOf(statistics)],
} as const;

const dictionaryPageHeader = { valueCount: [1, "i32", true], encoding: [2, "i32", true], isSorted: [3, "bool"] } as const;

const dataPageHeaderV2 = {
	valueCount: [1, "i32", true],
	nullCount: [2, "i32", true],
	rowCount: [3, "i32", true],
	encoding: [4, "i32", true],
	definitionSize: [5, "i32", true],
	repetitionSize: [6, "i32", true],
	isCompressed: [7, "bool"],
	statistics: [8, structOf(statistics)],
} as const;

export const pageHeader = {
	type: [1, "i32", true],
	uncompressedSize: [2, "i32", true],
	compressedSize: [3, "i32", true],
	crc: [4, "i32"],
	dataPage: [5, structOf(dataPageHeader)],
	dictionaryPage: [7, structOf(dictionaryPageHeader)],
	dataPageV2: [8, structOf(dataPageHeaderV2)],
} as const;

export { columnChunk };

export type FileMetadata = Struct<typeof fileMetadata>;
export type RowGroup = Struct<typeof rowGroup>;
export type ColumnChunk = Struct<typeof columnChunk>;
export type ColumnMetadata = Struct<typeof columnMetadata>;
export type SchemaElement = Struct<typeof schemaElement>;
export type LogicalType = Struct<typeof logicalType>;
export type TimeType = Struct<typeof timeType>;
export type PageHeader = Struct<typeof pageHeader>;
export type Statistics = Struct<typeof statistics>;
