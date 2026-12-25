import type { Block, Header } from "../../common/block.ts";
import { stringToBytes } from "../../common/bstr.ts";
import type { Settings } from "../../common/settings.ts";
import type { Files } from "../files.ts";
import { Checksums } from "./checksums.ts";
import { checksumsCompression, type PartCodec, readPartCodec, writePartCodec } from "./codecs.ts";
import { writeColumnList } from "./column-list.ts";
import type { SkipIndex } from "./indexes/index.ts";
import { type Granularity, type MarkType, markExtension } from "./marks.ts";
import { MinMaxIndex } from "./minmax.ts";
import { DataPart, filesOfColumn, type PartMemory } from "./part.ts";
import type { PartName } from "./part-name.ts";
import { CompactPartWriter, type PartWriter, WidePartWriter, type WriterSettings, type WrittenPart } from "./part-writer.ts";
import { type PartitionValues, writePartition } from "./partition.ts";
import type { PartSchema } from "./schema.ts";
import type { StorageSettings } from "./settings.ts";
import type { PartSparsity } from "./sparse.ts";
import { memorySize } from "./streams.ts";
import { PartTtl } from "./ttl-info.ts";

/** Settings of new files. Some of them are those of the table, and some are those of the query. */
export function writerSettings(query: Settings, table: StorageSettings, adaptive: boolean): WriterSettings {
	return {
		granularityRows: table.number("index_granularity"),
		granularityBytes: adaptive ? table.number("index_granularity_bytes") : 0,
		minCompressBlockSize: table.number("min_compress_block_size") || query.number("min_compress_block_size"),
		maxCompressBlockSize: table.number("max_compress_block_size") || query.number("max_compress_block_size"),
		compressMarks: table.bool("compress_marks"),
		marksCodec: table.string("marks_compression_codec"),
		marksBlockSize: table.number("marks_compress_block_size"),
		compressPrimaryKey: table.bool("compress_primary_key"),
		primaryKeyCodec: table.string("primary_key_compression_codec"),
		primaryKeyBlockSize: table.number("primary_key_compress_block_size"),
		maxDictionarySize: query.number("low_cardinality_max_dictionary_size"),
		singleDictionary: query.bool("low_cardinality_use_single_dictionary_for_part"),
		compactDiscriminators: table.bool("use_compact_variant_discriminators_serialization"),
		objectVersion1: query.bool("merge_tree_use_v1_object_and_dynamic_serialization"),
		maxFileNameLength: table.bool("replace_long_file_name_to_hash") ? table.number("max_file_name_length") : 0,
	};
}

/** Says whether a new part of this size has all columns in one file. */
export function isCompactSize(settings: StorageSettings, bytes: number, rows: number): boolean {
	if (settings.number("index_granularity_bytes") === 0) return false;
	return bytes < settings.number("min_bytes_for_wide_part") || rows < settings.number("min_rows_for_wide_part");
}

/** Says whether a new part of this size stays in memory until it is merged with others. */
export function isMemorySize(settings: StorageSettings, bytes: number, rows: number): boolean {
	if (settings.number("index_granularity_bytes") === 0) return false;
	return bytes < settings.number("min_bytes_for_compact_part") || rows < settings.number("min_rows_for_compact_part");
}

export const uncompressed = readPartCodec("CODEC(NONE)");
/** A part in memory is one large granule that is not compressed. */
const memorySettings: Partial<WriterSettings> = {
	granularityRows: Number.MAX_SAFE_INTEGER,
	granularityBytes: Number.MAX_SAFE_INTEGER,
	compressMarks: false,
	compressPrimaryKey: false,
};

export interface PartOutputOptions {
	readonly files: Files;
	/** Folder of the new part. */
	readonly path: string;
	readonly name: PartName;
	readonly schema: PartSchema;
	readonly columns: Header;
	/** Which columns leave out default values. */
	readonly sparsity: PartSparsity;
	readonly codec: PartCodec;
	readonly compact: boolean;
	/** The part is not for the disk. `files` are then files in memory too. */
	readonly inMemory?: boolean | undefined;
	/** Granules can have different sizes. */
	readonly adaptive: boolean;
	/** Whether marks are compressed, if it is not as the table says. */
	readonly compressMarks?: boolean | undefined;
	/** Sizes of the granules if they are known, since the rows are those of another part. */
	readonly granularity?: Granularity | undefined;
	readonly settings: Settings;
	readonly indexes?: readonly SkipIndex[] | undefined;
	readonly blocksAreGranules?: boolean | undefined;
	readonly partition?: PartitionValues | undefined;
	readonly ranges?: MinMaxIndex | undefined;
	readonly uuid?: string | undefined;
	readonly sync?: boolean | undefined;
	/** The part that a projection belongs to. */
	readonly parent?: DataPart | undefined;
}

export interface PartEnding {
	readonly ttl?: PartTtl | undefined;
	readonly sequences?: Uint8Array | undefined;
	readonly projections?: ReadonlyMap<string, DataPart> | undefined;
	/** Columns whose values have all expired. Their files are removed. */
	readonly expired?: ReadonlySet<string> | undefined;
	/** Counts of default values in what was written, if they were not known before. */
	readonly sparsity?: PartSparsity | undefined;
	/** All columns, if some of them were written by others, with the checksums of their files. */
	readonly columns?: Header | undefined;
	readonly checksums?: Checksums | undefined;
	/** The result has these ranges instead of those given before. */
	readonly ranges?: MinMaxIndex | undefined;
	/** The part that some files were taken over from, with their names. Rows, key and partition are as they were. */
	readonly memory?: PartMemory | undefined;
	readonly taken?: { readonly part: DataPart; readonly files: ReadonlySet<string> } | undefined;
}

/** Writes a part: its columns first, and at the end all that is known about them. */
export class PartOutput {
	readonly options: PartOutputOptions;
	readonly #writer: PartWriter;
	readonly #markType: MarkType;
	/** Bytes of each column, for a part in memory. */
	readonly #columnBytes = new Map<string, number>();
	rows = 0;

	/** `writesKey` is false if only some columns are written. */
	constructor(options: PartOutputOptions, writtenOffsets?: Set<string>, writesKey = true) {
		const { files, path, schema, compact, adaptive, inMemory } = options;
		this.options = options;
		const common = writerSettings(options.settings, schema.settings, adaptive);
		const settings = { ...common, compressMarks: options.compressMarks ?? common.compressMarks, ...(inMemory ? memorySettings : {}) };
		this.#markType = { compact, adaptive, compressed: settings.compressMarks };
		files.makeFolder(path);
		const writer = {
			files,
			path,
			compact,
			columns: options.columns,
			description: schema.metadata.columns,
			sparsity: options.sparsity,
			codec: inMemory ? uncompressed : options.codec,
			settings,
			primaryKey: writesKey ? schema.primaryKey : undefined,
			indexes: inMemory ? [] : options.indexes,
			granularity: options.granularity,
			blocksAreGranules: options.blocksAreGranules,
			sync: options.sync,
		};
		this.#writer = compact ? new CompactPartWriter(writer) : new WidePartWriter(writer, writtenOffsets);
	}

	/** Takes sorted rows with all columns of the table, of the primary key and of the indexes. */
	write(block: Block): void {
		if (block.rows === 0) return;
		this.#writer.write(block);
		this.rows += block.rows;
		if (!this.options.inMemory) return;
		for (const { name } of this.options.columns) {
			this.#columnBytes.set(name, (this.#columnBytes.get(name) ?? 0) + memorySize(block.find(name)!.column));
		}
	}

	finish(ending: PartEnding = {}): DataPart {
		const written = this.#writer.finish();
		const memory = this.options.inMemory
			? { columnBytes: this.#columnBytes, hash: written.checksums.get("data.bin")!.uncompressed!.hash }
			: undefined;
		return finishPart(this.options, this.#markType, written, this.rows, { ...ending, memory });
	}
}

/** Writes the small files of a part whose columns are there. */
export function finishPart(
	options: Omit<PartOutputOptions, "settings" | "compact" | "adaptive" | "indexes" | "granularity">,
	markType: MarkType,
	written: WrittenPart,
	rows: number,
	ending: PartEnding,
): DataPart {
	const { files, path, schema, parent, uuid, codec, sync, partition = [] } = options;
	const { projections = new Map<string, DataPart>(), ttl = new PartTtl(), taken, memory } = ending;
	const ranges = ending.ranges ?? options.ranges ?? new MinMaxIndex();
	const checksums = new Checksums();
	if (ending.checksums) checksums.addAll(ending.checksums);
	checksums.addAll(written.checksums);
	for (const name of written.replaced) checksums.delete(name);
	for (const [name, projection] of projections) {
		checksums.add(`${name}.proj`, { size: projection.bytes, hash: projection.content.checksums.totalHash() });
	}
	const { granularity } = written;
	// Marks without row counts stand for full granules, but the last one has fewer rows.
	if (!markType.adaptive && granularity.marks > 0) granularity.addToLast(rows - granularity.rows);
	let columns = ending.columns ?? options.columns;
	const sparsity = options.sparsity;
	if (ending.sparsity) sparsity.replaceCounts(ending.sparsity);
	if (ending.expired && ending.expired.size > 0 && !markType.compact) {
		removeColumns(files, path, columns, ending.expired, sparsity, checksums, markExtension(markType));
		columns = columns.filter(({ name }) => !ending.expired!.has(name));
	}

	const put = (name: string, content: string | Uint8Array, hashed: boolean): void => {
		if (taken?.files.has(name)) return;
		const bytes = typeof content === "string" ? stringToBytes(content) : content;
		files.write(`${path}/${name}`, bytes, { sync: sync ?? false });
		if (hashed) checksums.addPlain(name, bytes);
	};
	if (!parent) {
		if (uuid) put("uuid.txt", uuid, true);
		// With the old syntax the names of the parts say it.
		if (!options.name.days) {
			if (schema.partitionTypes.length > 0) put("partition.dat", writePartition(partition, schema.partitionTypes), true);
			if (ranges.filled) for (const [name, bytes] of ranges.write(schema.partitionColumns)) put(name, bytes, true);
		}
	}
	put("count.txt", String(rows), true);
	if (!ttl.empty) put("ttl.txt", ttl.write(), true);
	if (sparsity.size > 0) put("serialization.json", sparsity.toJson(), true);
	put("columns.txt", writeColumnList(columns), false);
	put("metadata_version.txt", String(schema.metadata.version), false);
	put("default_compression_codec.txt", writePartCodec(codec), false);
	put("checksums.txt", checksums.write(checksumsCompression), false);
	if (ending.sequences) put("sn.txt", ending.sequences, false);

	const part = new DataPart(
		files,
		path,
		options.name,
		schema,
		{
			columns,
			sparsity,
			rows,
			checksums: memory ? memoryChecksums() : checksums,
			memory,
			markType,
			granularity,
			partition,
			ranges,
			ttl,
			codec,
			metadataVersion: schema.metadata.version,
			uuid,
			primaryIndex: taken ? undefined : written.primaryIndex,
			projections,
			sequences: ending.sequences,
		},
		parent,
	);
	part.modified = Date.now();
	return part;
}

/** What the server says about a part in memory: one file with nothing in it. */
function memoryChecksums(): Checksums {
	const checksums = new Checksums();
	checksums.add("data.bin", { size: 0, hash: new Uint8Array(16) });
	return checksums;
}

/** Removes the files of some columns, but not those that other columns need too. */
function removeColumns(
	files: Files,
	path: string,
	columns: Header,
	names: ReadonlySet<string>,
	sparsity: PartSparsity,
	checksums: Checksums,
	marks: string,
): void {
	const streams = new Map(columns.map((column) => [column.name, filesOfColumn(column, sparsity.serialization(column), checksums)]));
	const uses = new Map<string, number>();
	for (const own of streams.values()) for (const file of own) uses.set(file, (uses.get(file) ?? 0) + 1);
	for (const name of names) {
		for (const file of streams.get(name) ?? []) {
			const left = uses.get(file)! - 1;
			uses.set(file, left);
			if (left > 0) continue;
			for (const extension of [".bin", marks]) {
				checksums.delete(file + extension);
				files.remove(`${path}/${file}${extension}`);
			}
		}
		sparsity.columns.delete(name);
	}
}
