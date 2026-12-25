import type { ByteString } from "../../../common/bstr.ts";
import { type AvroRecord, readRecords, writeRecords } from "../../../formats/avro/objects.ts";
import { writeJson } from "./json.ts";
import type { TableMetadata } from "./metadata.ts";

/**
 * The files that say which data files a table has: a list of manifests for each snapshot, and the manifests, which name the files. Both are
 * files of Avro, and have their schemas in them twice, once in the words of Avro and once in those of Iceberg.
 */

type Kind =
	| "int"
	| "long"
	| "string"
	| "boolean"
	| "bytes"
	| { readonly record: readonly Field[] }
	| { readonly list: Kind; readonly id: number }
	/** Avro has it as a list of pairs, as the keys are numbers. */
	| { readonly map: readonly [key: Kind, value: Kind]; readonly ids: readonly [key: number, value: number] };

type Field = readonly [id: number, name: string, kind: Kind, doc?: string, isOptional?: "optional"];

const partitionSummary: readonly Field[] = [
	[509, "contains_null", "boolean", "True if any file has a null partition value"],
	[518, "contains_nan", "boolean", "True if any file has a nan partition value", "optional"],
	[510, "lower_bound", "bytes", "Partition lower bound for all files", "optional"],
	[511, "upper_bound", "bytes", "Partition upper bound for all files", "optional"],
];

const manifestList: readonly Field[] = [
	[500, "manifest_path", "string", "Location URI with FS scheme"],
	[501, "manifest_length", "long", "Total file size in bytes"],
	[502, "partition_spec_id", "int", "Spec ID used to write"],
	[517, "content", "int", "Contents of the manifest: 0=data, 1=deletes"],
	[515, "sequence_number", "long", "Sequence number when the manifest was added"],
	[516, "min_sequence_number", "long", "Lowest sequence number in the manifest"],
	[503, "added_snapshot_id", "long", "Snapshot ID that added the manifest"],
	[504, "added_files_count", "int", "Added entry count"],
	[505, "existing_files_count", "int", "Existing entry count"],
	[506, "deleted_files_count", "int", "Deleted entry count"],
	[512, "added_rows_count", "long", "Added rows count"],
	[513, "existing_rows_count", "long", "Existing rows count"],
	[514, "deleted_rows_count", "long", "Deleted rows count"],
	[507, "partitions", { list: { record: partitionSummary }, id: 508 }, "Summary for each partition", "optional"],
	[519, "key_metadata", "bytes", "Encryption key metadata blob", "optional"],
];

const perColumn = (key: number, value: number, kind: Kind = "long"): Kind => ({ map: ["int", kind], ids: [key, value] });

const dataFile: readonly Field[] = [
	[134, "content", "int", "Contents of the file: 0=data, 1=position deletes, 2=equality deletes"],
	[100, "file_path", "string", "Location URI with FS scheme"],
	[101, "file_format", "string", "File format name: avro, orc, or parquet"],
	[102, "partition", { record: [] }, "Partition data tuple, schema based on the partition spec"],
	[103, "record_count", "long", "Number of records in the file"],
	[104, "file_size_in_bytes", "long", "Total file size in bytes"],
	[108, "column_sizes", perColumn(117, 118), "Map of column id to total size on disk", "optional"],
	[109, "value_counts", perColumn(119, 120), "Map of column id to total count, including null and NaN", "optional"],
	[110, "null_value_counts", perColumn(121, 122), "Map of column id to null value count", "optional"],
	[137, "nan_value_counts", perColumn(138, 139), "Map of column id to number of NaN values in the column", "optional"],
	[125, "lower_bounds", perColumn(126, 127, "bytes"), "Map of column id to lower bound", "optional"],
	[128, "upper_bounds", perColumn(129, 130, "bytes"), "Map of column id to upper bound", "optional"],
	[131, "key_metadata", "bytes", "Encryption key metadata blob", "optional"],
	[132, "split_offsets", { list: "long", id: 133 }, "Splittable offsets", "optional"],
	[135, "equality_ids", { list: "int", id: 136 }, "Equality comparison field IDs", "optional"],
	[140, "sort_order_id", "int", "Sort order ID", "optional"],
];

const manifest: readonly Field[] = [
	[0, "status", "int"],
	[1, "snapshot_id", "long", undefined, "optional"],
	[3, "sequence_number", "long", undefined, "optional"],
	[4, "file_sequence_number", "long", undefined, "optional"],
	[2, "data_file", { record: dataFile }],
];

/** `id` is the number of the field or the item, after which records are named. */
function avroType(kind: Kind, id: number): unknown {
	if (typeof kind === "string") return kind;
	if ("record" in kind) return avroRecord(`r${id}`, kind.record);
	if ("list" in kind) return { type: "array", items: avroType(kind.list, kind.id), "element-id": kind.id };
	const [key, value] = kind.ids;
	const pair: readonly Field[] = [
		[key, "key", kind.map[0]],
		[value, "value", kind.map[1]],
	];
	return { type: "array", items: avroRecord(`k${key}_v${value}`, pair), logicalType: "map" };
}

const avroRecord = (name: string, fields: readonly Field[]): object => ({
	type: "record",
	name,
	fields: fields.map(([id, field, kind, doc, isOptional]) => {
		const type = avroType(kind, id);
		return { name: field, type: isOptional ? ["null", type] : type, doc, ...(isOptional && { default: null }), "field-id": id };
	}),
});

function icebergType(kind: Kind): unknown {
	if (typeof kind === "string") return kind === "bytes" ? "binary" : kind;
	if ("record" in kind) return icebergStruct(kind.record);
	if ("list" in kind) return { type: "list", "element-id": kind.id, element: icebergType(kind.list), "element-required": true };
	const [key, value] = kind.map.map(icebergType);
	return { type: "map", "key-id": kind.ids[0], key, "value-id": kind.ids[1], value, "value-required": true };
}

const icebergStruct = (fields: readonly Field[]): object => ({
	type: "struct",
	fields: fields.map(([id, name, kind, doc, isOptional]) => ({ id, name, required: !isOptional, type: icebergType(kind), doc })),
});

const schemasOf = (name: string, fields: readonly Field[]): { avro: ByteString; iceberg: ByteString } => ({
	avro: JSON.stringify(avroRecord(name, fields)),
	iceberg: JSON.stringify({ "schema-id": 0, ...icebergStruct(fields) }),
});

export const listSchemas = schemasOf("manifest_file", manifestList);
export const manifestSchemas = schemasOf("manifest_entry", manifest);

/** One manifest in the list of a snapshot. The numbers of a file of the first version are not all there. */
export type ManifestFile = AvroRecord & { readonly manifest_path: ByteString };

/** Other writers have other names for some fields. */
const oldNames: Readonly<Record<string, string>> = {
	added_data_files_count: "added_files_count",
	existing_data_files_count: "existing_files_count",
	deleted_data_files_count: "deleted_files_count",
};

export const readManifestList = (file: Uint8Array): ManifestFile[] =>
	readRecords(file).map((record) => {
		const named = Object.entries(record).map(([name, value]) => [oldNames[name] ?? name, value] as const);
		return Object.fromEntries(named) as unknown as ManifestFile;
	});

/** Fields that a list has to have, but that lists of the first version may leave out. */
const listDefaults: AvroRecord = Object.fromEntries(
	manifestList.flatMap(([, name, kind, , isOptional]) => (isOptional || kind === "string" ? [] : [[name, 0]])),
);

export interface NewSnapshot {
	readonly id: bigint;
	readonly sequenceNumber: number;
}

export function writeManifestList(files: readonly ManifestFile[], { id, sequenceNumber }: NewSnapshot, table: TableMetadata): Uint8Array {
	const whole = files.map((file) => {
		const known = Object.entries(file).filter(([, value]) => value !== null);
		return { ...listDefaults, ...Object.fromEntries(known) };
	});
	return writeRecords(listSchemas.avro, whole, {
		"format-version": String(table.formatVersion),
		"snapshot-id": String(id),
		"parent-snapshot-id": String(table.snapshot?.id ?? null),
		"sequence-number": String(sequenceNumber),
		"iceberg.schema": listSchemas.iceberg,
	});
}

export interface DataFile {
	readonly path: ByteString;
	readonly rows: number;
	readonly size: number;
}

/** A manifest with one new file. */
export function writeManifest({ path, rows, size }: DataFile, { formatVersion, schema }: TableMetadata): Uint8Array {
	const file = { content: 0, file_path: path, file_format: "PARQUET", partition: {}, record_count: rows, file_size_in_bytes: size };
	return writeRecords(manifestSchemas.avro, [{ status: 1, data_file: file }], {
		schema: writeJson(schema),
		"format-version": String(formatVersion),
		"partition-spec-id": "0",
		"partition-spec": "[]",
		content: "data",
		"iceberg.schema": manifestSchemas.iceberg,
	});
}

export interface ManifestEntry {
	readonly path: ByteString;
	readonly format: ByteString;
	/** The file has rows of the table, and not those that were deleted. */
	readonly hasRows: boolean;
	/** The file is not a part of the table any more. */
	readonly isGone: boolean;
}

export const readManifest = (file: Uint8Array): ManifestEntry[] =>
	readRecords(file).map(({ status, data_file: data }) => {
		const { file_path: path, file_format: format, content } = data as AvroRecord;
		return { path: String(path), format: String(format), hasRows: !content, isGone: status === 2 };
	});
