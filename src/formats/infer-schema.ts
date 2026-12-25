import type { Header } from "../common/block.ts";
import { ByteReader } from "../common/bytes.ts";
import { DbError, markTextError, toDbError } from "../common/errors.ts";
import { VERSION } from "../common/version.ts";
import type { FormatSettings } from "../serialization/index.ts";
import { joinBytes } from "./read-blocks.ts";
import { findFormat } from "./registry.ts";

/** Finds the names and types of the columns in data that do not say them. */

export type ByteSource = Uint8Array | Iterable<Uint8Array> | AsyncIterable<Uint8Array>;

export interface InferredSchema {
	readonly columns: Header;
	/** False if the order of the columns means nothing, as in JSON; then the order of the table that is written to is better. */
	readonly hasFixedOrder: boolean;
}

/** True for formats from whose data the columns can be found out. */
export function canInferSchema(name: string): boolean {
	return findFormat(name).createSchemaReader !== undefined;
}

const cannotExtract = (text: string): DbError => new DbError("CANNOT_EXTRACT_STREAM_STRUCTURE", text);

const textOf = (error: unknown): string => `${toDbError(markTextError(error)).display()} (version ${VERSION})`;

const canTryNext = (error: unknown): boolean =>
	error instanceof DbError && (error.codeName === "EMPTY_DATA_PASSED" || error.codeName === "ONLY_NULLS_WHILE_READING_SCHEMA");

/** The first bytes of a source, of which it reads no more than somebody asks for. */
export class SourceStart {
	readonly #iterator: AsyncIterator<Uint8Array> | Iterator<Uint8Array> | undefined;
	#bytes: Uint8Array;
	isWhole: boolean;

	constructor(source: ByteSource) {
		this.isWhole = source instanceof Uint8Array;
		this.#bytes = source instanceof Uint8Array ? source : new Uint8Array(0);
		if (source instanceof Uint8Array) return;
		this.#iterator = Symbol.asyncIterator in source ? source[Symbol.asyncIterator]() : source[Symbol.iterator]();
	}

	/** Gives at least `count` bytes if the source has so many. */
	async peek(count: number): Promise<Uint8Array> {
		const parts = [this.#bytes];
		let size = this.#bytes.length;
		while (!this.isWhole && size < count) {
			const next = await this.#iterator!.next();
			if (next.done) this.isWhole = true;
			else {
				parts.push(next.value);
				size += next.value.length;
			}
		}
		if (parts.length > 1) this.#bytes = joinBytes(parts);
		return this.#bytes;
	}

	/** Reads everything again from the start, those bytes too that were looked at. */
	async *[Symbol.asyncIterator](): AsyncGenerator<Uint8Array, void, undefined> {
		try {
			if (this.#bytes.length > 0) yield this.#bytes;
			this.#bytes = new Uint8Array(0);
			while (!this.isWhole) {
				const next = await this.#iterator!.next();
				if (next.done) this.isWhole = true;
				else yield next.value;
			}
		} finally {
			await this.close();
		}
	}

	async close(): Promise<void> {
		if (!this.isWhole) await this.#iterator?.return?.();
		this.isWhole = true;
	}
}

/** 1 MiB. */
const firstPiece = 1 << 20;

/**
 * Finds the columns of data in a format. Several sources, for example files, are tried one after the other with `tryNext`, if the first ones
 * are empty or have nothing but nulls. A {@link SourceStart} can be read from the start afterwards.
 */
export async function inferSchema(
	name: string,
	sources: ByteSource | SourceStart | Iterable<ByteSource | SourceStart> | AsyncIterable<ByteSource | SourceStart>,
	settings: FormatSettings,
	{ tryNext = false }: { tryNext?: boolean } = {},
): Promise<InferredSchema> {
	const { createSchemaReader, hasFixedColumns, findRowsEnd } = findFormat(name);
	if (!createSchemaReader) {
		throw new DbError("BAD_ARGUMENTS", `${name} file format doesn't support schema inference. You must specify the structure manually`);
	}
	if (hasFixedColumns) {
		try {
			return { columns: await createSchemaReader(settings).read(new ByteReader(new Uint8Array(0)), 0), hasFixedOrder: true };
		} catch (error) {
			if (error instanceof DbError && error.codeName === "STD_EXCEPTION") throw error;
			throw cannotExtract(`Cannot extract stream structure from ${name} format file. Error: ${toDbError(error).message}`);
		}
	}
	let maxRows = settings.maxRowsForSchemaInference;
	let problems = "";
	let isFirst = true;
	for await (const one of tryNext ? (sources as Iterable<ByteSource>) : [sources as ByteSource]) {
		const source = one instanceof SourceStart ? one : new SourceStart(one);
		try {
			for (let size = firstPiece; ; size *= 2) {
				const bytes = await source.peek(size);
				if (bytes.length === 0) {
					const problem = `Cannot extract table structure from ${name} format file, file is empty`;
					if (!tryNext) throw cannotExtract(problem);
					problems += `\n${problem}`;
					break;
				}
				let end = bytes.length;
				if (!source.isWhole) {
					end = findRowsEnd ? findRowsEnd(bytes, end, settings, true) : 0;
					if (end === 0) continue;
				}
				const reader = createSchemaReader(settings);
				try {
					const columns = await reader.read(new ByteReader(bytes, 0, end), maxRows);
					// All rows were read, but there may be more of them.
					if (!source.isWhole && reader.rowsRead < maxRows && !reader.isDone) continue;
					return { columns, hasFixedOrder: reader.hasFixedOrder };
				} catch (error) {
					if (!source.isWhole && canTryNext(error) && reader.rowsRead < maxRows) continue;
					let problem = textOf(error);
					let isLast = false;
					maxRows -= reader.rowsRead;
					if (reader.rowsRead !== 0 && maxRows === 0) {
						problem +=
							"\nTo increase the maximum number of rows to read for structure determination, use setting input_format_max_rows_to_read_for_schema_inference";
						if (!isFirst) {
							problems += `\n${problem}`;
							break;
						}
						isLast = true;
					}
					if (!tryNext || isLast || !canTryNext(error)) {
						throw cannotExtract(
							`Cannot extract table structure from ${name} format file. Error: ${problem}. You can specify the structure manually`,
						);
					}
					problems += `\n${problem}`;
					break;
				}
			}
		} finally {
			if (!(one instanceof SourceStart)) await source.close();
		}
		isFirst = false;
		if (maxRows === 0) break;
	}
	throw cannotExtract(
		`All attempts to extract table structure from files failed. Errors:${problems}\nYou can specify the structure manually`,
	);
}
