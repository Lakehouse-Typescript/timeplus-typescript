import type { Column, ColumnBuilder } from "../../columns/index.ts";
import { Block, type Header, type NameAndType } from "../../common/block.ts";
import type { ByteWriter } from "../../common/bytes.ts";
import { cityHash128SeededInto } from "../../common/hash/index.ts";
import type { BulkWriteOptions, SubstreamPath } from "../../serialization/serialization.ts";
import { commonStructure, withStructure } from "../../types/index.ts";
import type { ColumnsDescription } from "../columns.ts";
import type { Files } from "../files.ts";
import { concatBlocks } from "./blocks.ts";
import { Checksums } from "./checksums.ts";
import { chooseCodec, codecByText, type PartCodec } from "./codecs.ts";
import { type IndexAggregator, indexFileName, type SkipIndex } from "./indexes/index.ts";
import { Granularity, markExtension, writeWord } from "./marks.ts";
import { type BlockCodec, CompressedOutput, FileOutput, MaybeCompressedOutput } from "./output.ts";
import type { BulkSerialization, PartSparsity } from "./sparse.ts";
import { hasDynamicStreams, hashedName, holdsValues, memorySize, streamFileName, typeOfStream } from "./streams.ts";
import { storageFormat, writeCell } from "./values.ts";

/** Settings that shape the files of a part. */
export interface WriterSettings {
	readonly granularityRows: number;
	/** 0 makes all granules but the last one the same. */
	readonly granularityBytes: number;
	readonly minCompressBlockSize: number;
	readonly maxCompressBlockSize: number;
	readonly compressMarks: boolean;
	readonly marksCodec: string;
	readonly marksBlockSize: number;
	readonly compressPrimaryKey: boolean;
	readonly primaryKeyCodec: string;
	readonly primaryKeyBlockSize: number;
	readonly maxDictionarySize: number;
	readonly singleDictionary: boolean;
	readonly compactDiscriminators: boolean;
	readonly objectVersion1: boolean;
	/** Names of streams that are longer are replaced by a hash of them; 0 turns this off. */
	readonly maxFileNameLength: number;
}

export interface PartWriterOptions {
	readonly files: Files;
	/** Folder of the part. */
	readonly path: string;
	readonly compact: boolean;
	/** Columns to write, in this order. */
	readonly columns: Header;
	/** For codecs and settings of columns. */
	readonly description: ColumnsDescription;
	readonly sparsity: PartSparsity;
	readonly codec: PartCodec;
	readonly settings: WriterSettings;
	/** Columns of the primary key, which blocks must have. Absent if the key is written elsewhere or does not change. */
	readonly primaryKey?: Header | undefined;
	readonly indexes?: readonly SkipIndex[] | undefined;
	/** Sizes of granules if they are given by columns that were written before. */
	readonly granularity?: Granularity | undefined;
	/** Each block becomes one granule. */
	readonly blocksAreGranules?: boolean | undefined;
	readonly sync?: boolean | undefined;
}

export interface WrittenPart {
	readonly checksums: Checksums;
	readonly granularity: Granularity;
	/** The primary key at each mark; empty if there is no key. */
	readonly primaryIndex: readonly Column[];
	/** Files that have another name now because the old one was too long. */
	readonly replaced: readonly string[];
}

interface Granule {
	readonly start: number;
	readonly rows: number;
	readonly mark: number;
	/** False if the granule was begun by the block before. */
	readonly fresh: boolean;
	readonly complete: boolean;
}

const dataExtension = ".bin";

/** One file with data and one with marks. */
class MarkedStream {
	readonly name: string;
	readonly data: CompressedOutput;
	readonly #file: FileOutput;
	readonly #marks: MaybeCompressedOutput;
	readonly #extensions: readonly [data: string, marks: string];

	constructor(options: PartWriterOptions, name: string, extension: string, codec: BlockCodec, blockSize: number) {
		const { files, path, settings, compact } = options;
		const marks = markExtension({ compact, adaptive: settings.granularityBytes > 0, compressed: settings.compressMarks });
		this.name = name;
		this.#extensions = [extension, marks];
		this.#file = new FileOutput(files, `${path}/${name}${extension}`);
		this.data = new CompressedOutput(this.#file, codec, blockSize);
		this.#marks = new MaybeCompressedOutput(
			new FileOutput(files, `${path}/${name}${marks}`),
			settings.compressMarks ? codecByText(settings.marksCodec) : undefined,
			settings.marksBlockSize,
		);
	}

	/** The place where the next byte goes. Starts a new block if the current one is large enough. */
	place(minBlockSize: number): readonly [block: number, inside: number] {
		if (this.data.offset >= minBlockSize) this.data.next();
		return [this.#file.size, this.data.offset];
	}

	writeMark([block, inside]: readonly [number, number], rows: number | undefined): void {
		const { buffer } = this.#marks;
		writeWord(buffer, block);
		writeWord(buffer, inside);
		if (rows !== undefined) writeWord(buffer, rows);
		this.#marks.settle();
	}

	finish(checksums: Checksums, sync: boolean): void {
		this.data.next();
		const [data, marks] = this.#extensions;
		checksums.add(this.name + data, { ...this.#file.finish(sync), uncompressed: this.data.checksum });
		checksums.add(this.name + marks, this.#marks.finish(sync));
	}
}

/** Writes columns, the primary key and the indexes of a part. The other files are made by the caller. */
export abstract class PartWriter {
	protected readonly options: PartWriterOptions;
	protected readonly settings: WriterSettings;
	protected readonly granularity: Granularity;
	/** Sizes of granules come from the blocks and are not given. */
	protected readonly computesGranularity: boolean;
	protected readonly adaptive: boolean;
	protected currentMark = 0;
	protected hasData = false;
	protected readonly checksums = new Checksums();
	readonly #primaryOutput: MaybeCompressedOutput | undefined;
	readonly #primaryBuilders: ColumnBuilder[] | undefined;
	#lastKeys: readonly Column[] = [];
	readonly #indexes: { readonly index: SkipIndex; readonly stream: MarkedStream; aggregator: IndexAggregator; granules: number }[];
	/** The paths and types that the columns in the first block have, for those where they depend on the values. */
	readonly #structures = new Map<string, Column>();

	constructor(options: PartWriterOptions) {
		this.options = options;
		this.settings = options.settings;
		this.adaptive = options.settings.granularityBytes > 0;
		this.computesGranularity = !options.granularity || options.granularity.marks === 0;
		this.granularity = options.granularity ?? new Granularity();
		const { files, path, primaryKey, settings } = options;
		if (primaryKey && primaryKey.length > 0) {
			const { compressPrimaryKey } = settings;
			this.#primaryBuilders = primaryKey.map(({ type }) => type.builder());
			this.#primaryOutput = new MaybeCompressedOutput(
				new FileOutput(files, `${path}/primary.${compressPrimaryKey ? "cidx" : "idx"}`),
				compressPrimaryKey ? codecByText(settings.primaryKeyCodec) : undefined,
				settings.primaryKeyBlockSize,
			);
		}
		this.#indexes = (options.indexes ?? []).map((index) => ({
			index,
			stream: new MarkedStream(
				options,
				indexFileName(index.description),
				index.formats.at(-1)!.extension,
				chooseCodec(undefined, { type: undefined, generic: false, default: options.codec }),
				settings.maxCompressBlockSize,
			),
			aggregator: index.aggregator(),
			granules: 0,
		}));
	}

	/** Takes sorted rows. The block may have more columns than the part, for keys and indexes. */
	abstract write(block: Block): void;

	protected abstract finishColumns(): string[];

	/** Gives the columns of a block the paths and types that those in the first block had. */
	protected adjusted(block: Block): Block {
		const dynamic = this.options.columns.filter(({ type }) => hasDynamicStreams(type));
		if (dynamic.length === 0) return block;
		const changed = new Map<string, Column>();
		for (const { name, type } of dynamic) {
			const column = block.find(name)!.column.full();
			const structure = this.#structures.get(name);
			if (structure) changed.set(name, withStructure(column, structure));
			else this.#structures.set(name, commonStructure(type, [column]));
		}
		return new Block(
			block.columns.map((entry) => ({ ...entry, column: changed.get(entry.name) ?? entry.column })),
			block.rows,
		);
	}

	finish(): WrittenPart {
		const replaced = this.options.columns.length > 0 ? this.finishColumns() : [];
		const sync = this.options.sync ?? false;
		const finalMark = this.adaptive && this.hasData;
		if (finalMark && this.computesGranularity) this.granularity.append(0);
		if (this.#primaryOutput) {
			if (finalMark) this.#writeKey(this.#lastKeys, this.#lastKeys[0]!.size - 1);
			this.checksums.add(this.#primaryOutput.file.path.split("/").at(-1)!, this.#primaryOutput.finish(sync));
		}
		for (const { stream, aggregator } of this.#indexes) {
			if (!aggregator.empty) aggregator.write(stream.data.buffer);
			stream.finish(this.checksums, sync);
		}
		return {
			checksums: this.checksums,
			granularity: this.granularity,
			primaryIndex: (this.#primaryBuilders ?? []).map((builder) => builder.finish()),
			replaced,
		};
	}

	/** How many rows a granule should have if rows are as large as those of a block. */
	protected granuleRows(block: Block): number {
		const { granularityRows, granularityBytes } = this.settings;
		if (!this.adaptive) return granularityRows;
		if (this.options.blocksAreGranules) return Math.max(block.rows, 1);
		const bytes = block.columns.reduce((total, { column }) => total + memorySize(column), 0);
		const rows =
			bytes >= granularityBytes
				? Math.floor(block.rows / Math.floor(bytes / granularityBytes))
				: Math.floor(granularityBytes / Math.max(Math.floor(bytes / block.rows), 1));
		return Math.max(Math.min(granularityRows, rows), 1);
	}

	/** Called after the columns of some granules were written. */
	protected writeIndexes(block: Block, granules: readonly Granule[]): void {
		const { primaryKey } = this.options;
		if (primaryKey && primaryKey.length > 0) {
			this.#lastKeys = primaryKey.map(({ name }) => block.find(name)!.column.full());
			for (const granule of granules) if (granule.fresh) this.#writeKey(this.#lastKeys, granule.start);
		}
		for (const state of this.#indexes) {
			const { index, stream } = state;
			for (const { start, rows, fresh, complete } of granules) {
				if (state.granules === index.description.granularity) {
					state.aggregator.write(stream.data.buffer);
					stream.data.settle();
					state.aggregator = index.aggregator();
					state.granules = 0;
				}
				if (state.aggregator.empty && fresh) {
					stream.writeMark(stream.place(this.settings.minCompressBlockSize), this.adaptive ? 1 : undefined);
				}
				state.aggregator.update(block, start, rows);
				if (complete) state.granules++;
			}
		}
	}

	/** Counts the current granule as complete for indexes although it has less rows than planned. */
	protected completeIndexGranule(): void {
		for (const state of this.#indexes) state.granules++;
	}

	#writeKey(columns: readonly Column[], row: number): void {
		const output = this.#primaryOutput!;
		columns.forEach((column, i) => {
			this.#primaryBuilders![i]!.appendFrom(column, row);
			writeCell(output.buffer, this.options.primaryKey![i]!.type, column, row);
		});
		output.settle();
	}

	protected codecFor(column: NameAndType, path: SubstreamPath): BlockCodec {
		return chooseCodec(this.options.description.get(column.name)?.codec, {
			type: typeOfStream(column.type, path),
			generic: !holdsValues(path),
			default: this.options.codec,
		});
	}
}

/** All columns in one file, granule after granule. */
export class CompactPartWriter extends PartWriter {
	#waiting: Block[] = [];
	#waitingRows = 0;
	readonly #file: FileOutput;
	readonly #marks: MaybeCompressedOutput;
	readonly #streams = new Map<string, CompressedOutput>();
	readonly #byCodec = new Map<string, CompressedOutput>();
	readonly #serializations: readonly BulkSerialization[];

	constructor(options: PartWriterOptions) {
		super(options);
		const { files, path, settings } = options;
		this.#file = new FileOutput(files, `${path}/data${dataExtension}`);
		const marks = `${path}/data${markExtension({ compact: true, adaptive: true, compressed: settings.compressMarks })}`;
		this.#marks = new MaybeCompressedOutput(
			new FileOutput(files, marks),
			settings.compressMarks ? codecByText(settings.marksCodec) : undefined,
			settings.marksBlockSize,
		);
		this.#serializations = options.columns.map((column) => options.sparsity.serialization(column));
		options.columns.forEach((column, i) => {
			if (!hasDynamicStreams(column.type)) this.#serializations[i]!.streams([], (path) => this.#stream(column, path));
		});
	}

	#stream(column: NameAndType, path: SubstreamPath): CompressedOutput {
		const name = streamFileName(column.name, path);
		let stream = this.#streams.get(name);
		if (!stream) {
			const codec = this.codecFor(column, path);
			stream = this.#byCodec.get(codec.id) ?? new CompressedOutput(this.#file, codec, this.settings.maxCompressBlockSize);
			this.#byCodec.set(codec.id, stream);
			this.#streams.set(name, stream);
		}
		return stream;
	}

	write(source: Block): void {
		const block = this.adjusted(source);
		if (this.computesGranularity) this.#plan(this.granuleRows(block), block.rows);
		this.#waiting.push(block);
		this.#waitingRows += block.rows;
		if (this.#waitingRows >= this.granularity.rowsOf(this.currentMark)) this.#flush();
	}

	/** Adds granules for the rows of a new block. They have at most half as many rows more or less than planned. */
	#plan(granuleRows: number, blockRows: number): void {
		const { granularity } = this;
		const first = granularity.marks > this.currentMark ? granularity.rowsOf(this.currentMark) - this.#waitingRows : 0;
		for (let row = first; row < blockRows; row += granuleRows) {
			const left = blockRows - row;
			if (left >= granuleRows || (blockRows < granuleRows && first === 0)) granularity.append(granuleRows);
			else if (left * 2 >= granuleRows) granularity.append(left);
			else granularity.addToLast(left);
		}
	}

	#flush(): void {
		const block = concatBlocks(this.#waiting);
		this.#waiting = [];
		this.#waitingRows = 0;
		const granules: Granule[] = [];
		for (let start = 0; start < block.rows; ) {
			const mark = this.currentMark + granules.length;
			const planned = this.granularity.rowsOf(mark);
			const rows = Math.min(planned, block.rows - start);
			granules.push({ start, rows, mark, fresh: true, complete: rows === planned });
			start += rows;
		}
		const last = granules[granules.length - 1]!;
		if (!last.complete) this.granularity.setLast(last.rows);
		for (const granule of granules) this.#writeGranule(block, granule);
		this.writeIndexes(block, granules);
		this.currentMark += granules.length;
	}

	#writeGranule(block: Block, { start, rows }: Granule): void {
		const marks = this.#marks.buffer;
		this.hasData = true;
		this.options.columns.forEach((column, i) => {
			let last: CompressedOutput | undefined;
			const options: BulkWriteOptions = {
				stream: (path) => {
					const stream = this.#stream(column, path);
					if (last && last !== stream) last.next();
					last = stream;
					return stream.buffer;
				},
				format: storageFormat,
				native: false,
				dictionaryLimit: 0,
				singleDictionary: false,
				statistics: "prefix",
				compactDiscriminators: this.settings.compactDiscriminators,
				objectVersion1: this.settings.objectVersion1,
			};
			writeWord(marks, this.#file.size);
			writeWord(marks, 0);
			const data = block.find(column.name)!.column.full();
			const serialization = this.#serializations[i]!;
			const state = serialization.writePrefix(data, [], options);
			serialization.writeBulk(data, start, start + rows, [], options, state);
			serialization.writeSuffix([], options, state);
			(last as CompressedOutput | undefined)?.next();
		});
		writeWord(marks, rows);
		this.#marks.settle();
	}

	protected finishColumns(): string[] {
		if (this.#waitingRows > 0) this.#flush();
		const sync = this.options.sync ?? false;
		if (this.hasData) {
			for (const _ of this.options.columns) {
				writeWord(this.#marks.buffer, this.#file.size);
				writeWord(this.#marks.buffer, 0);
			}
			writeWord(this.#marks.buffer, 0);
		}
		// One hash made of those of all codecs. The server takes them as its hash table has them, which is mostly the last one first.
		const hashes = [...this.#byCodec.values()].map((stream) => stream.checksum).reverse();
		const uncompressed = { size: hashes.reduce((total, { size }) => total + size, 0), hash: joinHashes(hashes.map(({ hash }) => hash)) };
		this.checksums.add(`data${dataExtension}`, { ...this.#file.finish(sync), uncompressed });
		this.checksums.add(this.#marks.file.path.split("/").at(-1)!, this.#marks.finish(sync));
		return [];
	}
}

function joinHashes(hashes: readonly Uint8Array[]): Uint8Array {
	const joined = new Int32Array(4);
	for (const hash of hashes) cityHash128SeededInto(hash, 0, 16, joined, joined);
	return new Uint8Array(joined.buffer);
}

type SavedMark = readonly [stream: MarkedStream, place: readonly [number, number]];

/** Each stream of each column in a file of its own. */
export class WidePartWriter extends PartWriter {
	readonly #streams = new Map<string, MarkedStream>();
	/** Names of streams that are too long, with the names of their files. */
	readonly #shortNames = new Map<string, string>();
	readonly #serializations: readonly BulkSerialization[];
	readonly #states: unknown[] = [];
	#started = false;
	#samples: readonly Column[] = [];
	/** Marks of the current granule by column. They are written when its rows are known. */
	#savedMarks: SavedMark[][] = [];
	#rowsInMark = 0;
	/** Offsets of nested columns that a column before has written. */
	readonly #writtenOffsets: Set<string> | undefined;

	/** `writtenOffsets` is shared among the writers of one part. */
	constructor(options: PartWriterOptions, writtenOffsets?: Set<string>) {
		super(options);
		this.#writtenOffsets = writtenOffsets;
		this.#serializations = options.columns.map((column) => options.sparsity.serialization(column));
		options.columns.forEach((column, i) => {
			if (!hasDynamicStreams(column.type)) this.#serializations[i]!.streams([], (path) => this.#stream(column, path));
		});
	}

	#stream(column: NameAndType, path: SubstreamPath): MarkedStream {
		const { maxFileNameLength, maxCompressBlockSize } = this.settings;
		const name = streamFileName(column.name, path);
		const known = this.#streams.get(name);
		if (known) return known;
		let file = name;
		if (maxFileNameLength > 0 && name.length > maxFileNameLength) {
			file = hashedName(name);
			this.#shortNames.set(name, file);
		}
		const own = this.options.description.get(column.name)?.settings?.find((change) => change.name === "max_compress_block_size");
		const blockSize = Number((own?.value as { value?: bigint } | undefined)?.value ?? 0) || maxCompressBlockSize;
		const stream = new MarkedStream(this.options, file, dataExtension, this.codecFor(column, path), blockSize);
		this.#streams.set(name, stream);
		return stream;
	}

	/** Visits the streams of a column that no column before it has written. */
	#visit(column: number, offsets: ReadonlySet<string>, visit: (stream: MarkedStream) => void): void {
		const description = this.options.columns[column]!;
		this.#serializations[column]!.streams(
			[],
			(path) => {
				if (path.at(-1)?.kind === "array_sizes" && offsets.has(streamFileName(description.name, path))) return;
				visit(this.#stream(description, path));
			},
			this.#samples[column],
		);
	}

	#remember(column: number, offsets: Set<string>): void {
		const { name } = this.options.columns[column]!;
		this.#serializations[column]!.streams(
			[],
			(path) => {
				if (path.at(-1)?.kind === "array_sizes") offsets.add(streamFileName(name, path));
			},
			this.#samples[column],
		);
	}

	#options(column: number, offsets: ReadonlySet<string>, statistics: "none" | "suffix"): BulkWriteOptions {
		const description = this.options.columns[column]!;
		const { maxDictionarySize, singleDictionary, compactDiscriminators, objectVersion1 } = this.settings;
		const stream = (path: SubstreamPath): ByteWriter | undefined => {
			if (path.at(-1)?.kind === "array_sizes" && offsets.has(streamFileName(description.name, path))) return undefined;
			return this.#stream(description, path).data.buffer;
		};
		return {
			stream,
			format: storageFormat,
			native: false,
			dictionaryLimit: maxDictionarySize,
			singleDictionary,
			statistics,
			compactDiscriminators,
			objectVersion1,
		};
	}

	write(source: Block): void {
		const block = this.adjusted(source);
		const { granularity } = this;
		if (this.computesGranularity) {
			const granuleRows = this.granuleRows(block);
			if (this.#rowsInMark > 0 && granularity.rowsOf(this.currentMark) - this.#rowsInMark > granuleRows) {
				this.#adjustLastMark(Math.max(this.#rowsInMark, granuleRows));
			}
			const first = this.#rowsInMark > 0 ? granularity.rowsOf(granularity.marks - 1) - this.#rowsInMark : 0;
			for (let row = first; row < block.rows; row += granuleRows) granularity.append(granuleRows);
		}
		const granules = this.#granules(block.rows);
		const columns = this.options.columns.map(({ name }) => block.find(name)!.column.full());
		if (!this.#started) this.#samples = columns.map((column) => column.cloneEmpty());
		const offsets = new Set(this.#writtenOffsets);
		columns.forEach((column, i) => {
			this.#writeColumn(i, column, granules, offsets);
		});
		this.#started = true;
		this.writeIndexes(block, granules);
		const last = granules[granules.length - 1]!;
		this.currentMark += last.complete ? granules.length : granules.length - 1;
		this.#rowsInMark = last.complete ? 0 : last.fresh ? last.rows : this.#rowsInMark + last.rows;
	}

	#granules(rows: number): Granule[] {
		const granules: Granule[] = [];
		let start = 0;
		let mark = this.currentMark;
		let written = this.#rowsInMark;
		while (start < rows) {
			const left = this.granularity.rowsOf(mark) - written;
			const count = Math.min(rows - start, left);
			granules.push({ start, rows: count, mark, fresh: written === 0, complete: count === left });
			start += count;
			mark++;
			written = 0;
		}
		return granules;
	}

	#writeColumn(i: number, column: Column, granules: readonly Granule[], offsets: Set<string>): void {
		const serialization = this.#serializations[i]!;
		if (!this.#started) this.#states[i] = serialization.writePrefix(column, [], this.#options(i, offsets, "none"));
		const options = this.#options(i, offsets, "none");
		for (const { start, rows, mark, fresh, complete } of granules) {
			this.hasData = true;
			if (fresh) this.#savedMarks[i] = this.#places(i, offsets);
			serialization.writeBulk(column, start, start + rows, [], options, this.#states[i]);
			this.#visit(i, offsets, (stream) => stream.data.settle());
			if (complete) this.#writeSavedMarks(i, this.granularity.rowsOf(mark));
		}
		this.#remember(i, offsets);
	}

	#places(column: number, offsets: ReadonlySet<string>): SavedMark[] {
		const marks: SavedMark[] = [];
		this.#visit(column, offsets, (stream) => marks.push([stream, stream.place(this.settings.minCompressBlockSize)]));
		return marks;
	}

	#writeSavedMarks(column: number, rows: number): void {
		for (const [stream, place] of this.#savedMarks[column]!) stream.writeMark(place, this.adaptive ? rows : undefined);
		this.#savedMarks[column] = [];
	}

	/** Gives the last granule, which is not full yet, less rows than planned. It ends here if it has them all. */
	#adjustLastMark(rows: number): void {
		const adjusts = this.computesGranularity && this.adaptive;
		if (adjusts) this.granularity.setLast(rows);
		if (this.#rowsInMark !== rows) return;
		for (let i = 0; i < this.options.columns.length; i++) this.#writeSavedMarks(i, this.granularity.rowsOf(this.currentMark));
		if (!adjusts) return;
		this.completeIndexGranule();
		this.currentMark++;
		this.#rowsInMark = 0;
	}

	protected finishColumns(): string[] {
		const sync = this.options.sync ?? false;
		if (this.#rowsInMark > 0) this.#adjustLastMark(this.#rowsInMark);
		const offsets = new Set(this.#writtenOffsets);
		for (let i = 0; i < this.options.columns.length; i++) {
			if (this.#started) {
				this.#serializations[i]!.writeSuffix([], this.#options(i, this.#writtenOffsets ?? offsets, "suffix"), this.#states[i]);
				this.#visit(i, offsets, (stream) => stream.data.settle());
			}
			if (!this.adaptive || !this.hasData) continue;
			for (const [stream, place] of this.#places(i, offsets)) stream.writeMark(place, 0);
			this.#remember(i, offsets);
		}
		if (this.#writtenOffsets) for (const name of offsets) this.#writtenOffsets.add(name);
		for (const stream of this.#streams.values()) stream.finish(this.checksums, sync);
		return [...this.#shortNames.keys()];
	}
}
