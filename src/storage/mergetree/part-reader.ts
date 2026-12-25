import { type Column, ColumnArray, type ColumnVector, concatColumns } from "../../columns/index.ts";
import { Block, type Header, type NameAndType } from "../../common/block.ts";
import { ByteReader } from "../../common/bytes.ts";
import { blockSize, checkedContentSize, decompressBlockInto } from "../../common/compression/index.ts";
import { DbError } from "../../common/errors.ts";
import { allReady } from "../../functions/not-ready.ts";
import { castColumn } from "../../interpreter/cast.ts";
import type { QueryContext } from "../../interpreter/context.ts";
import { collectRequiredColumns } from "../../interpreter/rewrite/index.ts";
import { getSerialization } from "../../serialization/index.ts";
import type { BulkReadOptions, Substream, SubstreamPath } from "../../serialization/serialization.ts";
import { type DataType, isArray, isNullable, isTuple, types } from "../../types/index.ts";
import { findSubcolumn, resolveSubcolumn, type Subcolumn } from "../../types/subcolumns.ts";
import type { ColumnsDescription } from "../columns.ts";
import { DefaultsFiller } from "../defaults.ts";
import type { OpenFile } from "../files.ts";
import { fullPath } from "../full-path.ts";
import type { Marks } from "./marks.ts";
import type { DataPart } from "./part.ts";
import type { BulkSerialization } from "./sparse.ts";
import { nestedName } from "./streams.ts";
import { storageFormat } from "./values.ts";

/** A place in a file of compressed blocks: where the block starts, and how many bytes of its content come before. */
interface Place {
	readonly block: number;
	readonly inside: number;
}

export interface BlockFileOptions {
	/** Takes the blocks as they are, without a look at their checksums. */
	readonly skipsChecksums?: boolean;
	/** Told how many bytes come from the file. */
	readonly onFileRead?: ((bytes: number) => void) | undefined;
}

/** A file of compressed blocks. */
export class BlockFile {
	readonly #file: OpenFile;
	readonly path: string;
	readonly #skipsChecksums: boolean;
	readonly #onFileRead: BlockFileOptions["onFileRead"];
	/** The last block that was read, since the next read often starts in the middle of it. */
	#last: { readonly at: number; readonly next: number; readonly bytes: Uint8Array } | undefined;

	constructor(file: OpenFile, path: string, { skipsChecksums = false, onFileRead }: BlockFileOptions = {}) {
		this.#file = file;
		this.path = path;
		this.#skipsChecksums = skipsChecksums;
		this.#onFileRead = onFileRead;
	}

	get end(): Place {
		return { block: this.#file.size(), inside: 0 };
	}

	/** The content between two places. `limit` is where the block of `end` ends, or a place behind it. */
	read(start: Place, end: Place, limit: number): ByteReader {
		const isNeeded = (at: number): boolean => at < end.block || (at === end.block && end.inside > 0);
		if (!isNeeded(start.block)) return new ByteReader(new Uint8Array(0), start.inside, 0);
		const known = this.#last?.at === start.block ? this.#last : undefined;
		const base = known ? known.next : start.block;
		if (known && !isNeeded(base))
			return new ByteReader(known.bytes, start.inside, start.block === end.block ? end.inside : known.bytes.length);

		// First the sizes, so that there is one array for all blocks.
		const source = this.#file.read(base, limit - base);
		this.#onFileRead?.(source.length);
		let total = known?.bytes.length ?? 0;
		let last = base;
		let lastStart = total;
		let next = base;
		while (isNeeded(next)) {
			const size = blockSize(source, next - base);
			if (size === undefined || next - base + size > source.length) {
				throw new DbError("CANNOT_READ_ALL_DATA", `Cannot read all data of a compressed block in file ${this.path}`);
			}
			last = next;
			lastStart = total;
			total += checkedContentSize(source, next - base, this.#skipsChecksums);
			next += size;
		}
		const bytes = new Uint8Array(total);
		if (known) bytes.set(known.bytes);
		let filled = known?.bytes.length ?? 0;
		for (let at = base; at < next; at += blockSize(source, at - base)!) filled = decompressBlockInto(source, at - base, bytes, filled);
		this.#last = { at: last, next, bytes: lastStart === 0 ? bytes : bytes.slice(lastStart) };
		return new ByteReader(bytes, start.inside, last === end.block ? lastStart + end.inside : total);
	}

	close(): void {
		this.#file.close();
	}
}

/** Where the block of a place ends at the latest. */
export function limitOf(marks: Marks, mark: number, place: Place, size: number): number {
	if (place.inside === 0) return place.block;
	for (let next = mark + 1; next < marks.count; next++) if (marks.block(next) > place.block) return marks.block(next);
	return size;
}

/** The files of a part that are open for reading. */
class PartFiles {
	readonly part: DataPart;
	readonly #options: BlockFileOptions;
	readonly #open = new Map<string, BlockFile>();

	constructor(part: DataPart, options: BlockFileOptions) {
		this.part = part;
		this.#options = options;
	}

	file(name: string): BlockFile {
		let file = this.#open.get(name);
		if (!file) {
			const path = `${this.part.path}/${name}.bin`;
			file = new BlockFile(this.part.files.open(path, "read"), path, this.#options);
			this.#open.set(name, file);
		}
		return file;
	}

	close(): void {
		for (const file of this.#open.values()) file.close();
		this.#open.clear();
	}
}

/** Reads one column, or a part of one, from whole granules. */
interface ColumnSource {
	readonly type: DataType;
	read(begin: number, end: number, rows: number): Column;
}

/** Reads some streams of a column of a wide part, each of which has a file of its own. */
class WideSource implements ColumnSource {
	readonly type: DataType;
	readonly #files: PartFiles;
	readonly #column: string;
	readonly #serialization: BulkSerialization;
	readonly #path: SubstreamPath;
	#state: unknown;
	#hasState = false;

	constructor(files: PartFiles, column: string, type: DataType, serialization: BulkSerialization, path: SubstreamPath = []) {
		this.type = type;
		this.#files = files;
		this.#column = column;
		this.#serialization = serialization;
		this.#path = path;
	}

	/** Gives the bytes of streams. Streams without a file are left out. */
	#options(read: (name: string, marks: Marks, file: BlockFile, path: SubstreamPath) => ByteReader): BulkReadOptions {
		const { part } = this.#files;
		const readers = new Map<string, ByteReader>();
		return {
			format: storageFormat,
			native: false,
			continuous: false,
			readStatistics: true,
			stream: (path) => {
				const name = part.streamFile(this.#column, path);
				if (name === undefined) return undefined;
				let reader = readers.get(name);
				if (!reader) readers.set(name, (reader = read(name, part.marks(name), this.#files.file(name), path)));
				return reader;
			},
		};
	}

	read(begin: number, end: number, rows: number): Column {
		if (!this.#hasState) {
			this.#state = this.#serialization.readPrefix(
				this.#path,
				// What comes before the first mark. The structure of json and dynamic columns has a file of its own, with statistics at the end.
				this.#options((_, marks, file, path) => {
					if (/_structure$/.test(path.at(-1)?.kind ?? "")) return file.read({ block: 0, inside: 0 }, file.end, file.end.block);
					const place = { block: marks.block(0), inside: marks.inside(0) };
					return file.read({ block: 0, inside: 0 }, place, limitOf(marks, 0, place, file.end.block));
				}),
			);
			this.#hasState = true;
		}
		const options = this.#options((_, marks, file, path) => {
			const start = { block: marks.block(begin), inside: marks.inside(begin) };
			let last = end;
			if (path.at(-1)?.kind === "dictionary_keys") {
				// Values can refer to a dictionary that is written after them, but before the next one starts.
				const isSame = (mark: number): boolean =>
					marks.block(mark) === marks.block(end - 1) && marks.inside(mark) === marks.inside(end - 1);
				while (last < marks.count && isSame(last)) last++;
			}
			if (last >= marks.count) return file.read(start, file.end, file.end.block);
			const stop = { block: marks.block(last), inside: marks.inside(last) };
			return file.read(start, stop, limitOf(marks, last, stop, file.end.block));
		});
		return this.#serialization.readBulk(rows, this.#path, options, this.#state);
	}
}

/** Reads a column of a compact part. All streams of a granule stand behind each other. */
class CompactSource implements ColumnSource {
	readonly type: DataType;
	readonly #files: PartFiles;
	readonly #index: number;
	readonly #serialization: BulkSerialization;

	constructor(files: PartFiles, index: number, type: DataType, serialization: BulkSerialization) {
		this.type = type;
		this.#files = files;
		this.#index = index;
		this.#serialization = serialization;
	}

	read(begin: number, end: number): Column {
		const { part } = this.#files;
		const file = this.#files.file("data");
		const marks = part.marks("data");
		const chunks: Column[] = [];
		for (let mark = begin; mark < end; mark++) {
			const start = { block: marks.block(mark, this.#index), inside: marks.inside(mark, this.#index) };
			const isLast = this.#index + 1 === marks.columns;
			const [nextMark, nextColumn] = isLast ? [mark + 1, 0] : [mark, this.#index + 1];
			const stop =
				nextMark < marks.count ? { block: marks.block(nextMark, nextColumn), inside: marks.inside(nextMark, nextColumn) } : file.end;
			const input = file.read(start, stop, stop.inside === 0 ? stop.block : file.end.block);
			const options: BulkReadOptions = {
				stream: () => input,
				format: storageFormat,
				native: false,
				continuous: false,
				readStatistics: true,
			};
			const state = this.#serialization.readPrefix([], options);
			chunks.push(this.#serialization.readBulk(part.granularity.rowsOf(mark), [], options, state));
		}
		return chunks.length === 1 ? chunks[0]! : concatColumns(chunks);
	}
}

/** Takes a part out of the values of another source. */
class ExtractSource implements ColumnSource {
	readonly #source: ColumnSource;
	readonly #subcolumn: Subcolumn;

	constructor(source: ColumnSource, subcolumn: Subcolumn) {
		this.#source = source;
		this.#subcolumn = subcolumn;
	}

	get type(): DataType {
		return this.#subcolumn.type;
	}

	read(begin: number, end: number, rows: number): Column {
		return this.#subcolumn.extract(this.#source.read(begin, end, rows));
	}
}

/** Finds the streams that a part of a column needs, if it does not need them all. */
function narrowSource(files: PartFiles, column: string, whole: DataType, name: string): ColumnSource | undefined {
	const path: Substream[] = [];
	let type = whole;
	let rest = name;
	while (isTuple(type)) {
		const { names, elements } = type;
		const index = names.findIndex((element) => rest === element || rest.startsWith(`${element}.`));
		if (index < 0) return undefined;
		path.push({ kind: "tuple_element", name: names[index]! });
		type = elements[index]!;
		if (rest === names[index]) return new WideSource(files, column, type, getSerialization(type), path);
		rest = rest.slice(names[index]!.length + 1);
	}
	if (rest === "null" && isNullable(type)) return plainSource(files, column, types.uint8, [...path, { kind: "null_map" }]);
	if (rest === "size0" && isArray(type)) return plainSource(files, column, types.uint64, [...path, { kind: "array_sizes" }]);
	return undefined;
}

const plainSource = (files: PartFiles, column: string, type: DataType, path: SubstreamPath): WideSource =>
	new WideSource(files, column, type, getSerialization(type), path);

function makeSource(files: PartFiles, column: NameAndType, subcolumn?: Subcolumn): ColumnSource {
	const { part } = files;
	const { name, type } = column;
	const serialization = part.serialization(column);
	if (part.isCompact) {
		const whole = new CompactSource(files, part.columnIndex(name), type, serialization);
		return subcolumn ? new ExtractSource(whole, subcolumn) : whole;
	}
	if (subcolumn && !part.content.sparsity.get(name)?.isSpecial) {
		const narrow = narrowSource(files, name, type, subcolumn.name);
		if (narrow) return narrow;
	}
	const whole = new WideSource(files, name, type, serialization);
	return subcolumn ? new ExtractSource(whole, subcolumn) : whole;
}

/** The name and type that a query knows a column by, and where its values come from. */
interface PlannedColumn extends NameAndType {
	source?: ColumnSource | undefined;
	/** Lengths of the arrays of a neighbor in the same nested column, if the column is not there itself. */
	sizes?: ColumnSource | undefined;
	/** The whole column that is made first, for parts of columns that are not there. */
	subcolumn?: { readonly column: NameAndType; readonly part: Subcolumn } | undefined;
}

export interface PartReaderOptions {
	/** Columns of the table as they are now. */
	readonly columns: ColumnsDescription;
	readonly context: QueryContext;
	/** New names of columns, with those that they still have in the part. */
	readonly renames?: ReadonlyMap<string, string> | undefined;
	/** Columns that are not in {@link columns}, with their types. */
	readonly others?: Header | undefined;
	readonly onFileRead?: BlockFileOptions["onFileRead"];
}

/** Reads columns of a part from whole granules. Columns that the part does not have get their default values. */
export class PartReader {
	readonly part: DataPart;
	readonly header: Header;
	readonly #files: PartFiles;
	readonly #context: QueryContext;
	readonly #description: ColumnsDescription;
	readonly #planned: PlannedColumn[] = [];
	/** Columns that are read just to compute defaults of others. */
	readonly #additional: PlannedColumn[] = [];
	#filler: DefaultsFiller | undefined;

	constructor(part: DataPart, names: readonly string[], options: PartReaderOptions) {
		const { columns, context, renames, others = [], onFileRead } = options;
		this.part = part;
		this.#files = new PartFiles(part, { skipsChecksums: !context.settings.bool("checksum_on_read"), onFileRead });
		this.#context = context;
		this.#description = columns;
		const byName = new Map(others.map((column) => [column.name, column]));
		const find = (name: string): NameAndType | undefined => columns.get(name) ?? byName.get(name);
		const oldNames = new Set(renames?.values());
		const nameInPart = (name: string): string => renames?.get(name) ?? name;
		// The part may have a column of this name that is known under another one now.
		const inPart = (name: string): NameAndType | undefined =>
			oldNames.has(name) && !renames!.has(name) ? undefined : part.column(nameInPart(name));
		const plan = (name: string): PlannedColumn => {
			const column = find(name);
			if (column) return this.#plan({ name, type: column.type }, inPart(name), nameInPart(name));
			const resolved = resolveSubcolumn({ get: find }, name);
			if (!resolved) throw new DbError("NO_SUCH_COLUMN_IN_STREAM", `There is no physical column or subcolumn ${name} in stream`);
			const { columnName, part: subcolumn } = resolved;
			const whole = { name: columnName, type: resolved.column.type };
			return this.#planPart(name, whole, subcolumn, inPart(columnName), nameInPart(columnName));
		};
		this.#planned = names.map(plan);
		this.header = this.#planned.map(({ name, type }) => ({ name, type }));

		// Expressions of defaults may need more columns.
		const seen = new Set(names);
		const visit = (name: string): void => {
			const expression = columns.get(name)?.defaultExpression;
			if (!expression) return;
			for (const needed of collectRequiredColumns(expression).names) {
				if (seen.has(needed)) continue;
				seen.add(needed);
				if (!find(needed) && !resolveSubcolumn({ get: find }, needed)) continue;
				const planned = plan(needed);
				if (planned.source) this.#additional.push(planned);
				else visit(needed);
			}
		};
		for (const planned of this.#planned) if (!planned.source) visit(planned.subcolumn?.column.name ?? planned.name);
	}

	#plan(column: NameAndType, inPart: NameAndType | undefined, nameInPart: string): PlannedColumn {
		if (inPart) return { ...column, source: makeSource(this.#files, inPart) };
		if (!isArray(column.type) || nestedName(nameInPart) === nameInPart) return column;
		// All arrays of a nested column have the same sizes.
		const neighbor = this.part.columns.find(({ name, type }) => isArray(type) && nestedName(name) === nestedName(nameInPart));
		return neighbor ? { ...column, sizes: makeSource(this.#files, neighbor, findSubcolumn(neighbor.type, "size0")) } : column;
	}

	#planPart(name: string, column: NameAndType, part: Subcolumn, inPart: NameAndType | undefined, nameInPart: string): PlannedColumn {
		const planned = { name, type: part.type, subcolumn: { column, part } };
		if (!inPart) return { ...planned, sizes: this.#plan(column, undefined, nameInPart).sizes };
		const theirs = findSubcolumn(inPart.type, part.name);
		if (theirs) return { name, type: part.type, source: makeSource(this.#files, inPart, theirs) };
		return planned;
	}

	/** Rows of the granules `[begin, end)`. */
	read(begin: number, end: number): Block {
		const rows = this.part.granularity.rowsIn(begin, end);
		const read = (list: readonly PlannedColumn[]) => allReady(list, (planned) => this.#read(planned, begin, end, rows));
		const found = read(this.#planned);
		if (found.every((column) => column !== undefined)) {
			return new Block(
				this.header.map(({ name, type }, i) => ({ name, type, column: found[i]! })),
				rows,
			);
		}
		const all = [...found, ...read(this.#additional)];
		return this.#explain(() => this.#fill(all, rows));
	}

	/** The conversion of a column that a query reads, as an action on all columns that are read. */
	#describeCast(name: string, { name: type }: DataType): string {
		const count = this.#planned.length;
		const place = this.#planned.findIndex((one) => one.name === name);
		// It goes where the last of the other columns was.
		const result = count === 1 ? 2 : place === count - 1 ? count - 2 : count - 1;
		return `FUNCTION _cast(${name} :: ${place}, '${type}' :: ${count}) -> _cast(${name}, '${type}') ${type} : ${result}`;
	}

	/** Computes something. Errors tell of which part the values are. */
	#explain<T>(compute: () => T): T {
		try {
			return compute();
		} catch (error) {
			const { files, path } = this.part;
			throw error instanceof DbError ? error.addMessage(`(while reading from part ${fullPath(files, path)}/)`) : error;
		}
	}

	#read({ type, source, sizes, name, subcolumn }: PlannedColumn, begin: number, end: number, rows: number): Column | undefined {
		if (source) {
			const column = source.read(begin, end, rows);
			if (column.size !== rows) {
				throw new DbError(
					"CANNOT_READ_ALL_DATA",
					`Cannot read all data of column ${name} in part ${this.part.path}: read ${column.size} of ${rows} rows`,
				);
			}
			if (source.type.equals(type)) return column;
			return this.#explain(() => {
				try {
					return castColumn(column, source.type, type, this.#context);
				} catch (error) {
					throw error instanceof DbError ? error.addMessage(`while executing '${this.#describeCast(name, type)}'`) : error;
				}
			});
		}
		if (this.#description.get(subcolumn?.column.name ?? name)?.defaultExpression) return undefined;
		const whole = subcolumn?.column.type ?? type;
		let column: Column;
		if (sizes && isArray(whole)) {
			const lengths = sizes.read(begin, end, rows) as ColumnVector;
			const offsets = new Uint32Array(rows + 1);
			for (let row = 0; row < rows; row++) offsets[row + 1] = offsets[row]! + Number(lengths.data[row]);
			column = new ColumnArray(offsets, whole.nested.defaults(offsets[rows]!));
		} else column = whole.defaults(rows);
		return subcolumn ? subcolumn.part.extract(column) : column;
	}

	#fill(columns: readonly (Column | undefined)[], rows: number): Block {
		const planned = [...this.#planned, ...this.#additional];
		const there = planned.flatMap(({ name, type }, i) => (columns[i] ? [{ name, type, column: columns[i] }] : []));
		const available = new Block(there, rows);
		const required = new Map<string, NameAndType>();
		for (const [i, { name, type, subcolumn }] of this.#planned.entries()) {
			const wanted = columns[i] || !subcolumn ? { name, type } : subcolumn.column;
			required.set(wanted.name, wanted);
		}
		this.#filler ??= new DefaultsFiller(available.header, [...required.values()], this.#description, this.#context);
		const filled = this.#filler.fill(available);
		return new Block(
			this.#planned.map(({ name, type, subcolumn }) => {
				const own = filled.find(name);
				if (own || !subcolumn) return { name, type, column: own!.column };
				return { name, type, column: subcolumn.part.extract(filled.find(subcolumn.column.name)!.column) };
			}),
			rows,
		);
	}

	close(): void {
		this.#files.close();
	}
}

/** Reads all rows of a part. */
export function readWholePart(part: DataPart, names: readonly string[], options: PartReaderOptions): Block {
	const reader = new PartReader(part, names, options);
	try {
		return reader.read(0, part.granularity.granules);
	} finally {
		reader.close();
	}
}
