import type { Block, Header } from "../../common/block.ts";
import { stringToBytes } from "../../common/bstr.ts";
import type { Settings } from "../../common/settings.ts";
import { ColumnsDescription } from "../columns.ts";
import type { Files } from "../files.ts";
import { Checksums } from "./checksums.ts";
import { type PartCodec, writePartCodec } from "./codecs.ts";
import { writeColumnList } from "./column-list.ts";
import type { SkipIndex } from "./indexes/index.ts";
import { type MarkType, markExtension } from "./marks.ts";
import { MinMaxIndex } from "./minmax.ts";
import { checksumsCompression, DataPart } from "./part.ts";
import type { PartName } from "./part-name.ts";
import { CompactPartWriter, type PartWriter, WidePartWriter, type WriterSettings, type WrittenPart } from "./part-writer.ts";
import { type PartitionValues, writePartition } from "./partition.ts";
import type { PartSchema } from "./schema.ts";
import type { StorageSettings } from "./settings.ts";
import type { PartSparsity } from "./sparse.ts";
import { hashedName, streamFileName } from "./streams.ts";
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
	/** Granules can have different sizes. */
	readonly adaptive: boolean;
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
}

/** Writes a part: its columns first, and at the end all that is known about them. */
export class PartOutput {
	readonly options: PartOutputOptions;
	readonly #writer: PartWriter;
	readonly #markType: MarkType;
	rows = 0;

	constructor(options: PartOutputOptions, writtenOffsets?: Set<string>) {
		const { files, path, schema, compact, adaptive } = options;
		this.options = options;
		const settings = writerSettings(options.settings, schema.settings, adaptive);
		this.#markType = { compact, adaptive, compressed: settings.compressMarks };
		files.makeFolder(path);
		const writer = {
			files,
			path,
			compact,
			columns: options.columns,
			description: schema.metadata.columns,
			sparsity: options.sparsity,
			codec: options.codec,
			settings,
			primaryKey: schema.primaryKey,
			indexes: options.indexes,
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
	}

	finish(ending: PartEnding = {}): DataPart {
		const written = this.#writer.finish();
		return finishPart(this.options, this.#markType, written, this.rows, ending);
	}
}

/** Writes the small files of a part whose columns are there. */
export function finishPart(
	options: Omit<PartOutputOptions, "settings" | "compact" | "adaptive" | "indexes">,
	markType: MarkType,
	written: WrittenPart,
	rows: number,
	ending: PartEnding,
): DataPart {
	const { files, path, schema, parent, uuid, codec, sync, partition = [] } = options;
	const { projections = new Map<string, DataPart>(), ttl = new PartTtl() } = ending;
	const ranges = ending.ranges ?? options.ranges ?? new MinMaxIndex();
	const checksums = new Checksums();
	if (ending.checksums) checksums.addAll(ending.checksums);
	checksums.addAll(written.checksums);
	for (const name of written.replaced) checksums.delete(name);
	for (const [name, projection] of projections) {
		checksums.add(`${name}.proj`, { size: projection.bytes, hash: projection.content.checksums.totalHash() });
	}
	let columns = ending.columns ?? options.columns;
	const sparsity = options.sparsity;
	if (ending.sparsity) sparsity.replaceCounts(ending.sparsity);
	if (ending.expired && ending.expired.size > 0 && !markType.compact) {
		removeColumns(files, path, columns, ending.expired, sparsity, checksums, markExtension(markType));
		columns = columns.filter(({ name }) => !ending.expired!.has(name));
	}

	const put = (name: string, content: string | Uint8Array, hashed: boolean): void => {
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
			checksums,
			markType,
			granularity: written.granularity,
			partition,
			ranges,
			ttl,
			codec,
			metadataVersion: schema.metadata.version,
			uuid,
			primaryIndex: written.primaryIndex,
			projections,
			sequences: ending.sequences,
		},
		parent,
	);
	part.modified = Date.now();
	return part;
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
	const serializations = ColumnsDescription.of(columns);
	const uses = new Map<string, number>();
	const streamsOf = (name: string): string[] => {
		const found: string[] = [];
		const column = serializations.get(name)!;
		sparsity.serialization(column).streams([], (stream) => {
			const full = streamFileName(name, stream);
			const file = [full, hashedName(full)].find((candidate) => checksums.has(`${candidate}.bin`));
			if (file) found.push(file);
		});
		return found;
	};
	for (const { name } of columns) for (const file of streamsOf(name)) uses.set(file, (uses.get(file) ?? 0) + 1);
	for (const { name } of columns) {
		if (!names.has(name)) continue;
		for (const file of streamsOf(name)) {
			const left = uses.get(file)! - 1;
			uses.set(file, left);
			if (left > 0) continue;
			for (const extension of [".bin", marks]) {
				checksums.delete(file + extension);
				files.remove(`${path}/${file}${extension}`);
			}
		}
	}
	for (const name of names) sparsity.columns.delete(name);
}
