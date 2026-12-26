import type { Column, Value } from "../../columns/index.ts";
import type { Header, NameAndType } from "../../common/block.ts";
import { bytesToString } from "../../common/bstr.ts";
import { ByteReader } from "../../common/bytes.ts";
import { blockSize, codecOfMethod } from "../../common/compression/index.ts";
import { DbError } from "../../common/errors.ts";
import { getSerialization } from "../../serialization/index.ts";
import type { SubstreamPath } from "../../serialization/serialization.ts";
import type { Files } from "../files.ts";
import { computeChecksums } from "./check-part.ts";
import { Checksums } from "./checksums.ts";
import { checksumsCompression, decompressAll, type PartCodec, partCodec, readPartCodec } from "./codecs.ts";
import { readColumnList } from "./column-list.ts";
import { findMarkType, Granularity, Marks, type MarkType, markExtension } from "./marks.ts";
import { MinMaxIndex } from "./minmax.ts";
import { PartName } from "./part-name.ts";
import { type PartitionValues, partitionId, partitionText, readPartition } from "./partition.ts";
import type { PartSchema } from "./schema.ts";
import { parseSequenceInfo } from "./sequence-info.ts";
import { type BulkSerialization, PartSparsity } from "./sparse.ts";
import { hasDynamicStreams, hashedName, streamFileName } from "./streams.ts";
import { PartTtl } from "./ttl-info.ts";
import { storageFormat } from "./values.ts";
import { ROW_EXISTS } from "./virtuals.ts";

/** `temporary` parts are being written, `outdated` ones have been replaced but may still be read. */
export type PartState = "temporary" | "precommitted" | "active" | "outdated" | "deleting" | "delete_on_destroy";

/** Bytes of a column or an index on disk. */
export interface StoredSize {
	compressed: number;
	uncompressed: number;
	marks: number;
}

/** What a part in memory knows instead of the sizes and hashes of its files. */
export interface PartMemory {
	readonly columnBytes: ReadonlyMap<string, number>;
	/** 16 bytes that say which rows are in it. */
	readonly hash: Uint8Array;
}

/** What is known about a part once it was written or read. */
export interface PartContent {
	readonly columns: Header;
	readonly sparsity: PartSparsity;
	readonly rows: number;
	readonly checksums: Checksums;
	readonly memory?: PartMemory | undefined;
	readonly markType: MarkType;
	readonly granularity: Granularity;
	readonly partition: PartitionValues;
	readonly ranges: MinMaxIndex;
	readonly ttl: PartTtl;
	readonly codec: PartCodec;
	readonly metadataVersion: number;
	readonly uuid?: string | undefined;
	readonly primaryIndex?: readonly Column[] | undefined;
	readonly projections: ReadonlyMap<string, DataPart>;
	/** `sn.txt`: numbers of the entries of a stream's log whose rows are in the part. */
	readonly sequences?: Uint8Array | undefined;
}

/** The file with a stream of a column, without its extension. Undefined if there is none. */
export function fileOfStream(column: string, path: SubstreamPath, checksums: Checksums, extension = ".bin"): string | undefined {
	const name = streamFileName(column, path);
	if (checksums.has(name + extension)) return name;
	const short = hashedName(name);
	return checksums.has(short + extension) ? short : undefined;
}

/** Files with the streams of a column of a wide part, without extensions, as far as they are there. */
export function filesOfColumn(
	{ name, type }: NameAndType,
	serialization: BulkSerialization,
	checksums: Checksums,
	sample?: Column,
): string[] {
	const files = new Set<string>();
	serialization.streams(
		[],
		(path) => {
			const file = fileOfStream(name, path, checksums);
			if (file) files.add(file);
		},
		sample,
	);
	if (hasDynamicStreams(type) && !sample) {
		// Without the values the streams are not known, but all of them start with the name of the column.
		const prefix = `${streamFileName(name, [])}.`;
		for (const file of checksums.names()) if (file.startsWith(prefix) && file.endsWith(".bin")) files.add(file.slice(0, -4));
	}
	return [...files];
}

/** Some rows of a table in the order of its key, in files that never change. */
export class DataPart {
	#files: Files;
	#path: string;
	name: PartName;
	readonly schema: PartSchema;
	readonly content: PartContent;
	/** The part that this projection belongs to. */
	readonly parent: DataPart | undefined;
	state: PartState = "temporary";
	/** Milliseconds since 1970. */
	modified = 0;
	/** When the part was replaced, in milliseconds since 1970. */
	removed = 0;
	/** How many queries read the part now. Its files stay until they are done. */
	readers = 0;
	/** There is a backup of the part. */
	frozen = false;
	#primaryIndex: readonly Column[] | undefined;
	readonly #columns: ReadonlyMap<string, number>;
	readonly #marks = new Map<string, Marks>();
	#columnSizes: Map<string, StoredSize> | undefined;
	#samples: Map<string, Column> | undefined;

	constructor(files: Files, path: string, name: PartName, schema: PartSchema, content: PartContent, parent?: DataPart) {
		this.#files = files;
		this.#path = path;
		this.name = name;
		this.schema = schema;
		this.content = content;
		this.parent = parent;
		this.#primaryIndex = content.primaryIndex;
		this.#columns = new Map(content.columns.map((column, i) => [column.name, i]));
	}

	get files(): Files {
		return this.#files;
	}

	/** Somebody needs the files, or those of a projection. */
	get isRead(): boolean {
		if (this.readers > 0) return true;
		for (const projection of this.content.projections.values()) if (projection.readers > 0) return true;
		return false;
	}

	/** The folder of the part. */
	get path(): string {
		return this.#path;
	}

	/** Says that the files have another folder now, which may be on another disk. Who reads the part goes on with that. */
	relocate(files: Files, path: string): void {
		for (const projection of this.content.projections.values()) {
			projection.relocate(files, path + projection.path.slice(this.#path.length));
		}
		this.#files = files;
		this.#path = path;
	}

	get columns(): Header {
		return this.content.columns;
	}

	get rows(): number {
		return this.content.rows;
	}

	get granularity(): Granularity {
		return this.content.granularity;
	}

	get isCompact(): boolean {
		return this.content.markType.compact;
	}

	/** The part is not on disk, because it is small. */
	get inMemory(): boolean {
		return this.content.memory !== undefined;
	}

	get type(): "Wide" | "Compact" | "InMemory" {
		return this.inMemory ? "InMemory" : this.isCompact ? "Compact" : "Wide";
	}

	get bytes(): number {
		return this.content.checksums.totalSize;
	}

	/** Some rows were marked as deleted and are still there. */
	get hasDeletedRows(): boolean {
		return this.#columns.has(ROW_EXISTS);
	}

	column(name: string): NameAndType | undefined {
		const index = this.#columns.get(name);
		return index === undefined ? undefined : this.columns[index];
	}

	columnIndex(name: string): number {
		return this.#columns.get(name) ?? -1;
	}

	/** Has a file, whatever is in it. */
	has(file: string): boolean {
		return this.content.checksums.has(file);
	}

	get partitionText(): string {
		return partitionText(this.content.partition, this.schema.partitionTypes);
	}

	serialization(column: NameAndType): BulkSerialization {
		return this.content.sparsity.serialization(column);
	}

	/** The key at each mark, by columns. */
	get primaryIndex(): readonly Column[] {
		this.#primaryIndex ??= readPrimaryIndex(
			this.files,
			this.path,
			this.schema.primaryKey,
			this.granularity.marks,
			this.has("primary.cidx"),
		);
		return this.#primaryIndex;
	}

	/** The same if it was needed before. */
	get loadedIndex(): readonly Column[] | undefined {
		return this.#primaryIndex;
	}

	/** Name of the file with a stream of a wide part, without its extension. Undefined if the part does not have it. */
	streamFile(column: string, path: SubstreamPath, extension = ".bin"): string | undefined {
		return fileOfStream(column, path, this.content.checksums, extension);
	}

	/** Marks of a file, given without its extension. */
	marks(file: string): Marks {
		let marks = this.#marks.get(file);
		if (!marks) {
			const { markType, granularity } = this.content;
			const isIndex = file.startsWith("skp_idx_");
			const name = `${file}${markExtension(markType)}`;
			const columns = markType.compact && !isIndex ? this.columns.length : 1;
			marks = readMarks(this.files, `${this.path}/${name}`, markType, columns).marks;
			if (!isIndex && marks.count !== granularity.marks) {
				const expected = (granularity.marks * (16 + (markType.adaptive ? 8 : 0))) | 0;
				throw new DbError(
					"CORRUPTED_DATA",
					`Bad size of marks file '${this.path}/${name}': ${this.files.size(`${this.path}/${name}`)}, must be: ${expected}`,
				);
			}
			this.#marks.set(file, marks);
		}
		return marks;
	}

	/** An empty column that knows the paths and types which a column of type json or dynamic has in this part. */
	sample(name: string, read: () => Column): Column {
		this.#samples ??= new Map();
		let sample = this.#samples.get(name);
		if (!sample) this.#samples.set(name, (sample = read()));
		return sample;
	}

	/** Forgets what can be read again. */
	unload(): void {
		this.#marks.clear();
		this.#primaryIndex = undefined;
	}

	/** Files that belong to the streams of a column of a wide part, without extensions. */
	filesOfColumn(column: NameAndType, sample?: Column): string[] {
		return filesOfColumn(column, this.serialization(column), this.content.checksums, sample);
	}

	/** Bytes of one stream; `file` is its name without the extension. */
	sizeOfFile(file: string): StoredSize {
		const { checksums, markType } = this.content;
		const data = checksums.get(`${file}.bin`);
		return {
			compressed: data?.size ?? 0,
			uncompressed: data?.uncompressed?.size ?? 0,
			marks: checksums.get(`${file}${markExtension(markType)}`)?.size ?? 0,
		};
	}

	/** Bytes of each column of a wide part. Compact parts have only the sum of all. */
	get columnSizes(): ReadonlyMap<string, StoredSize> {
		if (this.#columnSizes) return this.#columnSizes;
		this.#columnSizes = new Map();
		for (const [name, uncompressed] of this.content.memory?.columnBytes ?? []) {
			this.#columnSizes.set(name, { compressed: 0, uncompressed, marks: 0 });
		}
		if (this.isCompact) return this.#columnSizes;
		const seen = new Set<string>();
		for (const column of this.columns) {
			const total: StoredSize = { compressed: 0, uncompressed: 0, marks: 0 };
			for (const file of this.filesOfColumn(column)) {
				// Columns of a nested one share the sizes of their arrays; the first column counts them.
				if (seen.has(file)) continue;
				seen.add(file);
				addSize(total, this.sizeOfFile(file));
			}
			this.#columnSizes.set(column.name, total);
		}
		return this.#columnSizes;
	}

	get totalSize(): StoredSize {
		if (this.isCompact && !this.inMemory) return this.sizeOfFile("data");
		const total: StoredSize = { compressed: 0, uncompressed: 0, marks: 0 };
		for (const size of this.columnSizes.values()) addSize(total, size);
		return total;
	}
}

function addSize(total: StoredSize, { compressed, uncompressed, marks }: StoredSize): void {
	total.compressed += compressed;
	total.uncompressed += uncompressed;
	total.marks += marks;
}

function readPrimaryIndex(files: Files, path: string, key: Header, marks: number, compressed: boolean): readonly Column[] {
	if (key.length === 0) return [];
	const name = `${path}/primary.${compressed ? "cidx" : "idx"}`;
	const bytes = files.read(name);
	const input = new ByteReader(compressed ? decompressAll(bytes) : bytes);
	const builders = key.map(({ type }) => type.builder(marks));
	const serializations = key.map(({ type }) => getSerialization(type));
	for (let mark = 0; mark < marks; mark++) {
		for (let i = 0; i < key.length; i++) serializations[i]!.readBinary(input, builders[i]!, storageFormat);
	}
	if (!input.atEnd) throw new DbError("EXPECTED_END_OF_FILE", `Index file ${name} is unexpectedly long`);
	return builders.map((builder) => builder.finish());
}

function readMarks(files: Files, name: string, type: MarkType, columns: number): { marks: Marks; rows: number[] } {
	const bytes = files.read(name);
	return Marks.read(type.compressed ? decompressAll(bytes) : bytes, columns, type.adaptive, name);
}

/** Reads the rows of each granule out of the marks, or works them out if all granules are the same. */
function readGranularity(
	files: Files,
	path: string,
	type: MarkType,
	anyFile: string | undefined,
	columns: number,
	settings: PartSchema["settings"],
): Granularity {
	if (!anyFile) return new Granularity();
	const name = `${path}/${anyFile}${markExtension(type)}`;
	if (!files.exists(name)) throw new DbError("NO_FILE_IN_DATA_PART", `Marks file '${name}' doesn't exist`);
	const { marks, rows } = readMarks(files, name, type, columns);
	return new Granularity(type.adaptive ? rows : Array.from({ length: marks.count }, () => settings.number("index_granularity")));
}

const missing = (file: string, part: PartName, path: string): DbError =>
	new DbError("NO_FILE_IN_DATA_PART", `No ${file} in part ${part}, expected path ${path.replace(/^\//, "")}/${file}`);

/** The codec of the first block of a file, for old parts that do not say which one is theirs. */
function guessCodec(files: Files, path: string, checksums: Checksums): PartCodec {
	const file = checksums.names().find((name) => name.endsWith(".bin") && checksums.get(name)!.size > 0);
	if (!file) return partCodec();
	const bytes = files.read(`${path}/${file}`);
	return blockSize(bytes, 0) === undefined ? partCodec() : partCodec(codecOfMethod(bytes[16]!));
}

/** The part loaded, but its stream log metadata could not be parsed. */
export class BrokenPartSequences extends DbError {
	readonly part: DataPart;

	constructor(part: DataPart, cause: DbError) {
		super(cause.code, cause.message, { cause });
		this.part = part;
	}
}

/** Loads what is known about a part without reading its rows. */
export function loadPart(files: Files, path: string, name: PartName, schema: PartSchema, parent?: DataPart): DataPart {
	const names = files.list(path);
	const has = new Set(names);
	const read = (file: string): Uint8Array => files.read(`${path}/${file}`);
	const text = (file: string): string => bytesToString(read(file));
	const { settings } = schema;

	const foundType = findMarkType(names.filter((file) => !file.startsWith("skp_idx_"))) ?? findMarkType(names);
	if (!has.has("columns.txt")) {
		if (!foundType || foundType.compact) throw missing("columns.txt", name, path);
		// Proton tries to find the columns of wide parts by their files, but that fails for the first one already.
		const [first] = schema.metadata.columns.physical;
		throw new DbError("NO_SUCH_COLUMN_IN_STREAM", `There is no column or subcolumn ${first!.name} in part ${name}`);
	}
	const columns = readColumnList(read("columns.txt"));
	const markType = foundType ?? {
		adaptive: settings.number("index_granularity_bytes") > 0,
		compressed: false,
		compact: has.has("data.bin"),
	};
	const sparsity = new PartSparsity(columns, settings.number("ratio_of_defaults_for_sparse_serialization"));
	if (has.has("serialization.json")) sparsity.fromJson(text("serialization.json"));
	let checksums: Checksums;
	if (has.has("checksums.txt")) checksums = Checksums.read(read("checksums.txt"), checksumsCompression);
	else {
		checksums = computeChecksums({ files, path, name: String(name), columns, sparsity, isCompact: markType.compact });
		files.write(`${path}/checksums.txt`, checksums.write(checksumsCompression));
	}

	let anyFile: string | undefined;
	if (markType.compact) anyFile = "data";
	else {
		const extension = markExtension(markType);
		getSerialization(columns[0]!.type).streams([], (stream) => {
			const file = streamFileName(columns[0]!.name, stream);
			anyFile ??= has.has(file + extension) ? file : has.has(hashedName(file) + extension) ? hashedName(file) : undefined;
		});
		anyFile ??= names.find((file) => file.endsWith(extension) && !file.startsWith("skp_idx_"))?.slice(0, -extension.length);
	}
	const granularity = readGranularity(files, path, markType, anyFile, markType.compact ? columns.length : 1, settings);
	if (granularity.marks > 0 && !has.has("count.txt")) throw missing("count.txt", name, path);
	const rows = has.has("count.txt") ? Number(text("count.txt")) : 0;
	// Without the rows of each granule all of them count as full, also the last one.
	if (!markType.adaptive && granularity.marks > 0) granularity.addToLast(rows - granularity.rows);

	const { partitionTypes, partitionColumns } = schema;
	let partition: readonly Value[] = [];
	let ranges = new MinMaxIndex();
	if (!parent && name.days) {
		// The old syntax has no files for them, the name of the part says it.
		partition = [Number(name.partition)];
		ranges = MinMaxIndex.ofDays(name.days);
	} else if (!parent) {
		if (partitionTypes.length > 0) partition = readPartition(read("partition.dat"), partitionTypes);
		if (rows > 0 && partitionColumns.length > 0) ranges = MinMaxIndex.read(partitionColumns, read);
	}
	if (!parent) {
		const id = partitionId(partition, partitionTypes);
		if (id !== name.partition) {
			throw new DbError(
				"CORRUPTED_DATA",
				`While loading part ${path}: calculated partition ID: ${id} differs from partition ID in part name: ${name.partition}`,
			);
		}
	}
	checkSizes(files, path, schema, checksums, rows, parent === undefined && !name.days);

	const projections = new Map<string, DataPart>();
	const sequences = has.has("sn.txt") ? read("sn.txt") : undefined;
	const part = new DataPart(
		files,
		path,
		name,
		schema,
		{
			columns,
			sparsity,
			rows,
			checksums,
			markType,
			granularity,
			partition,
			ranges,
			ttl: has.has("ttl.txt") ? PartTtl.read(read("ttl.txt")) : new PartTtl(),
			codec: has.has("default_compression_codec.txt")
				? readPartCodec(text("default_compression_codec.txt"))
				: guessCodec(files, path, checksums),
			metadataVersion: has.has("metadata_version.txt") ? Number(text("metadata_version.txt")) : schema.metadata.version,
			uuid: has.has("uuid.txt") ? text("uuid.txt") : undefined,
			projections,
			sequences,
		},
		parent,
	);
	part.modified = files.modified(`${path}/checksums.txt`);
	if (!settings.bool("primary_key_lazy_load")) void part.primaryIndex;
	for (const projection of parent ? [] : schema.projections) {
		const folder = `${projection.name}.proj`;
		if (!has.has(folder)) continue;
		const inner = loadPart(files, `${path}/${folder}`, projectionPartName, schema.projection(projection), part);
		projections.set(projection.name, inner);
	}
	if (sequences) {
		try {
			parseSequenceInfo(bytesToString(sequences));
		} catch (error) {
			if (parent || !(error instanceof DbError)) throw error;
			throw new BrokenPartSequences(part, error);
		}
	}
	return part;
}

/** All parts of projections have the same name, since there is just one in each part. */
export const projectionPartName = new PartName("all", 0, 0, 0);

function checkSizes(files: Files, path: string, schema: PartSchema, checksums: Checksums, rows: number, hasPartition: boolean): void {
	const need = (file: string, text = file): void => {
		if (!checksums.has(file)) throw new DbError("NO_FILE_IN_DATA_PART", `No checksum for ${text}`);
	};
	if (schema.primaryKey.length > 0 && !checksums.has("primary.cidx")) need("primary.idx", "primary.idx or primary.cidx");
	need("count.txt");
	if (hasPartition && schema.partitionTypes.length > 0) need("partition.dat");
	if (hasPartition && rows > 0) {
		for (const { name } of schema.partitionColumns) {
			if (!checksums.has(`minmax_${streamFileName(name, [])}.idx`)) {
				throw new DbError("NO_FILE_IN_DATA_PART", `No minmax idx file checksum for column ${name}`);
			}
		}
	}
	for (const [file, { size }] of checksums.entries()) {
		if (file.endsWith(".proj")) continue;
		const full = `${path}/${file}`;
		if (!files.exists(full)) throw new DbError("FILE_DOESNT_EXIST", `${full} doesn't exist`);
		const found = files.size(full);
		if (found !== size) {
			throw new DbError("BAD_SIZE_OF_FILE_IN_DATA_PART", `${full} has unexpected size: ${found} instead of ${size}`);
		}
	}
}
