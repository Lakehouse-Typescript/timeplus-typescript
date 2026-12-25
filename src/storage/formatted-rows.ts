import type { Column } from "../columns/index.ts";
import { Block, type Header, type NameAndType } from "../common/block.ts";
import type { ByteString } from "../common/bstr.ts";
import { type ByteSource, type CompressionMethod, decompressStream, newCompressor } from "../common/compression/index.ts";
import { DbError, toDbError } from "../common/errors.ts";
import { VERSION } from "../common/version.ts";
import { inferSchema } from "../formats/infer-schema.ts";
import type { OutputFormat } from "../formats/output-format.ts";
import { readBlocks } from "../formats/read-blocks.ts";
import { createOutput, findFormat } from "../formats/registry.ts";
import { schemaKey } from "../formats/schema-key.ts";
import { whenReady } from "../functions/not-ready.ts";
import type { QueryContext } from "../interpreter/context.ts";
import { inputParams } from "../interpreter/input-params.ts";
import { columnsOf } from "../interpreter/table-reading.ts";
import { Chunk } from "../processors/chunk.ts";
import { Operator } from "../processors/operator.ts";
import { type FormatSettings, formatSettingsFrom } from "../serialization/index.ts";
import { types } from "../types/index.ts";
import { maximumSize } from "../types/memory-size.ts";
import { resolveSubcolumn } from "../types/subcolumns.ts";
import { ColumnsDescription } from "./columns.ts";
import { CellDefaults } from "./defaults.ts";
import type { LastChange, SchemaCache } from "./schema-cache.ts";
import type { ReadRequest, Sink, Table } from "./table.ts";

/** Reading and writing of rows in a format, for tables that keep them in files or get them from elsewhere. */

/** Data in a format, for example a file. */
export interface DataPlace {
	/** Stands in messages and in `_path`. */
	readonly path: string;
	/** Stands in messages instead of the path. */
	readonly name?: string | undefined;
	readonly compression: CompressionMethod;
	/** The size of the buffers in which a file is read. */
	readonly bufferSize?: number;
	/** The bytes, or nothing if the place is to be left out. Called when the ones before have been read. */
	open(): ByteSource | undefined | Promise<ByteSource | undefined>;
}

type Places = Iterable<DataPlace> | AsyncIterable<DataPlace>;

/** Bytes that are on their way, or nothing if a place is to be left out. */
type Opened = { cancel(): unknown } | undefined;

/** Whoever reads the bytes hears that they could not be had. */
// biome-ignore lint/correctness/useYield: it stands in for bytes
async function* failing(error: unknown): AsyncGenerator<Uint8Array, void> {
	throw error;
}

/** Opens up to `most` files before they are read, so that nobody waits for each of them. */
export async function* openAhead<File>(
	files: Iterable<File> | AsyncIterable<File>,
	most: number,
	open: (file: File) => Promise<Opened>,
	place: (file: File) => Omit<DataPlace, "open">,
): AsyncGenerator<DataPlace, void> {
	const opened: { readonly file: File; readonly bytes: Promise<Opened> }[] = [];
	const next = (): DataPlace => {
		const { file, bytes } = opened.shift()!;
		return { ...place(file), open: () => bytes.then((stream) => stream as unknown as AsyncIterable<Uint8Array> | undefined, failing) };
	};
	try {
		for await (const file of files) {
			const bytes = open(file);
			bytes.catch(() => {});
			opened.push({ file, bytes });
			if (opened.length > most) yield next();
		}
		while (opened.length > 0) yield next();
	} finally {
		for (const { bytes } of opened) bytes.then((stream) => stream?.cancel()).catch(() => {});
	}
}

/** Formats whose rows can be told apart without knowing what is in them. */
const textRows = /^(CSV|TabSeparated|TSV|TabSeparatedRaw|TSVRaw|CustomSeparated)$/;

const plain = ({ name, type }: NameAndType): NameAndType => ({ name, type });

/** Called before the first row is read. What it gives is called in the end, with true if everything was read without an error. */
export type StartReading = () => Promise<(isDone: boolean) => void>;

/** Gives rows that are read from several places, one after the other. */
class PlacesSource extends Operator {
	readonly name: string;
	readonly #rows: AsyncGenerator<Chunk, void>;

	constructor(name: string, header: Header, rows: AsyncGenerator<Chunk, void>) {
		super(header);
		this.name = name;
		this.#rows = rows;
	}

	async next(): Promise<Chunk | undefined> {
		const { value, done } = await this.#rows.next();
		return done ? undefined : (value as Chunk);
	}

	override totals(): undefined {
		return undefined;
	}

	override extremes(): undefined {
		return undefined;
	}

	override close(): void {
		this.#rows.return().catch(() => {});
	}
}

/** Reads the columns that a query asks for out of data in a format. */
export class FormatReading {
	/** The columns of the request. */
	readonly header: Header;
	readonly #table: Table;
	readonly #request: ReadRequest;
	readonly #format: string;
	readonly #settings: FormatSettings;
	/** Columns that are read. */
	readonly #read: Header;
	/** Only the number of rows matters, and values are not even looked at. */
	readonly #counts: boolean;

	/** `settings` are those of the table; those of the query count if there are none. */
	constructor(table: Table, request: ReadRequest, format: string, settings?: FormatSettings) {
		const { columns: names, context, onlyCount } = request;
		this.#table = table;
		this.#request = request;
		this.#format = format;
		this.header = columnsOf(table, names);
		const ownSettings = settings ?? formatSettingsFrom(context.settings);
		const { columns } = table.metadata;
		const own = names.filter((name) => !this.#isVirtual(name));
		const readsSome = findFormat(format).canReadSomeColumns?.(ownSettings) ?? false;
		const counts = (onlyCount || own.length === 0) && context.settings.bool("optimize_count_from_files");
		this.#settings = counts && readsSome ? { ...ownSettings, skipUnknownFields: true } : ownSettings;
		const all = columns.physical.map(plain);
		if (counts && readsSome) this.#read = [];
		else if (counts && textRows.test(format)) this.#read = all.map(({ name }) => ({ name, type: types.string }));
		else if (!readsSome) this.#read = all;
		else if (own.length === 0) {
			this.#read = [all.reduce((best, one) => ((maximumSize(one.type) ?? 100) < (maximumSize(best.type) ?? 100) ? one : best))];
		} else {
			const stored = own.map((name) => (columns.get(name) ? name : resolveSubcolumn(columns, name)!.column.name));
			this.#read = [...new Set(stored)].map((name) => plain(columns.get(name)!));
		}
		this.#counts = counts;
	}

	#isVirtual(name: string): boolean {
		return !this.#table.metadata.columns.get(name) && this.#table.virtuals.some((virtual) => virtual.name === name);
	}

	/** The rows of all places. `name` is that of the processor. */
	source(places: Places, start?: StartReading, name: string = this.#table.engine): Operator {
		return new PlacesSource(name, this.header, this.#started(places, start));
	}

	async *#started(places: Places, start: StartReading | undefined): AsyncGenerator<Chunk, void> {
		const end = await start?.();
		let isDone = false;
		try {
			yield* this.#rows(places);
			isDone = true;
		} finally {
			end?.(isDone);
		}
	}

	async *#rows(places: Places): AsyncGenerator<Chunk, void> {
		const { context, maxBlockSize } = this.#request;
		const windowLogMax = context.settings.number("zstd_window_log_max");
		const fills = !this.#counts && this.#table.metadata.columns.physical.some(({ defaultExpression }) => defaultExpression);
		const cells = fills ? new CellDefaults(this.#read, this.#table.metadata.columns, context) : undefined;
		for await (const { path, name = path, compression, bufferSize = 0, open } of places) {
			const bytes = await open();
			if (!bytes) continue;
			const source = compression === "none" ? bytes : decompressStream(compression, bytes, { windowLogMax });
			const params = { ...inputParams(context), maxRows: maxBlockSize, source: name, bufferSize: compression === "none" ? bufferSize : 0 };
			for await (const { block, missing } of readBlocks(this.#format, this.#read, source, this.#settings, params)) {
				const filled = cells ? await whenReady(() => cells.fill(block, missing)) : block;
				yield new Chunk(
					this.header.map((column) => this.#take(column, filled, path)),
					block.rows,
				);
			}
		}
	}

	#take({ name, type }: NameAndType, block: Block, path: string): Column {
		if (this.#isVirtual(name)) {
			return type.constant(name === "_file" ? path.slice(path.lastIndexOf("/") + 1) : path, block.rows).full();
		}
		if (this.#counts) return type.defaults(block.rows);
		const own = block.find(name);
		if (own) return own.column;
		const { part, column } = resolveSubcolumn({ get: (whole) => block.find(whole) }, name)!;
		return part.extract(column.column);
	}
}

/** Where the bytes of a {@link FormatSink} go. */
export interface ByteSink {
	write(bytes: Uint8Array): void | Promise<void>;
	finish(): void | Promise<void>;
	abort(error: unknown): void;
}

export interface FormatSinkOptions {
	readonly compression: CompressionMethod;
	readonly level?: number;
	readonly windowLog?: number;
	/** There is data of the format before this, so that what stands at its start is left out. */
	readonly continues?: boolean;
}

/** Writes rows in a format. */
export class FormatSink implements Sink {
	readonly header: Header;
	readonly #output: OutputFormat;
	readonly #out: ByteSink;
	readonly #compressor: ReturnType<typeof newCompressor> | undefined;

	constructor(header: Header, format: string, settings: FormatSettings, out: ByteSink, options: FormatSinkOptions) {
		this.header = header;
		this.#out = out;
		this.#output = createOutput(format, header, settings);
		if (options.continues) this.#output.skipPrefix();
		if (options.compression !== "none") this.#compressor = newCompressor(options.compression, options);
	}

	async #pass(): Promise<void> {
		const bytes = this.#output.take();
		const packed = this.#compressor ? this.#compressor.push(bytes) : bytes;
		if (packed.length > 0) await this.#out.write(packed);
	}

	async write({ columns, rows }: Chunk): Promise<void> {
		this.#output.write(
			new Block(
				this.header.map(({ name, type }, i) => ({ name, type, column: columns[i]! })),
				rows,
			),
		);
		await this.#pass();
	}

	async finish(): Promise<void> {
		this.#output.finish();
		await this.#pass();
		const rest = this.#compressor?.finish();
		if (rest && rest.length > 0) await this.#out.write(rest);
		await this.#out.finish();
	}

	abort(error: unknown): void {
		this.#out.abort(error);
	}
}

/** Throws if nothing can be read or written in a format, or if there is no such format. */
export function checkFormatName(name: string): void {
	findFormat(name);
}

/** Lets columns that were found once be used again. */
export interface KnownSchemas {
	readonly cache: SchemaCache;
	readonly sources: readonly ByteString[];
	readonly changed: LastChange;
}

/** Like {@link inferColumns}, but looks into `known` first if there is such a thing. */
export async function findColumns(
	format: string,
	places: readonly DataPlace[],
	settings: FormatSettings,
	context: QueryContext,
	known: KnownSchemas | undefined,
): Promise<ColumnsDescription> {
	if (!known) return inferColumns(format, places, settings, context);
	const { cache, sources, changed } = known;
	const key = schemaKey(format, settings);
	const found = await cache.find(sources, format, key, changed, context.counters);
	const columns = found ?? (await inferColumns(format, places, settings, context));
	cache.add(sources, format, key, columns, context.counters);
	return columns;
}

/**
 * Finds the columns of data in a format. With several places the next one is tried if one has nothing but nulls. Formats that do not tell
 * the order of their columns get them in the order of the table that an `INSERT` writes to.
 */
export async function inferColumns(
	format: string,
	places: readonly DataPlace[],
	settings: FormatSettings,
	context: QueryContext,
): Promise<ColumnsDescription> {
	const all = sourcesOf(format, places, context);
	const first = places.length > 1 || findFormat(format).hasFixedColumns ? undefined : (await all.next()).value;
	const { columns, hasFixedOrder } = await inferSchema(format, first ?? all, settings, { tryNext: first === undefined });
	const target = hasFixedOrder ? undefined : context.insertTable;
	if (!target) return ColumnsDescription.of(columns);
	const names = context.catalog.get(target.id).metadata.columns.physical.map(({ name }) => name);
	const known = new Map(columns.map((column) => [column.name, column]));
	const ordered = names.flatMap((name) => known.get(name) ?? []);
	return ColumnsDescription.of(names.length === columns.length && ordered.length === names.length ? ordered : columns);
}

/** The bytes of the places that are not empty. */
async function* sourcesOf(format: string, places: readonly DataPlace[], context: QueryContext): AsyncGenerator<ByteSource, void> {
	const windowLogMax = context.settings.number("zstd_window_log_max");
	let isFirst = true;
	for (const { open, compression } of places) {
		let bytes: ByteSource | undefined;
		try {
			bytes = await open();
		} catch (error) {
			throw new DbError(
				"CANNOT_EXTRACT_STREAM_STRUCTURE",
				`Cannot extract table structure from ${format} format file:\n${toDbError(error).display()} (version ${VERSION})\nYou can specify the structure manually`,
			);
		}
		if (!bytes) continue;
		isFirst = false;
		yield compression === "none" ? bytes : decompressStream(compression, bytes, { windowLogMax });
	}
	if (!isFirst) return;
	throw new DbError(
		"CANNOT_EXTRACT_STREAM_STRUCTURE",
		`Cannot extract stream structure from ${format} format file, because all files are empty. You must specify stream structure manually`,
	);
}

export const noFiles = (format: string): DbError =>
	new DbError(
		"CANNOT_EXTRACT_STREAM_STRUCTURE",
		`Cannot extract stream structure from ${format} format file, because there are no files with provided path. You must specify stream structure manually`,
	);
