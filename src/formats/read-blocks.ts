import type { Header } from "../common/block.ts";
import { ByteReader } from "../common/bytes.ts";
import { DbError, toDbError } from "../common/errors.ts";
import type { FormatSettings } from "../serialization/index.ts";
import type { InputBlock, InputFormat, InputParams } from "./input-format.ts";
import { createInput, findFormat } from "./registry.ts";

export interface ReadOptions extends InputParams {
	/** How many bytes are gathered before they are read. */
	readonly pieceSize?: number;
	/** The data are a file, which is read in buffers of this size. */
	readonly bufferSize?: number;
}

/** 1 MiB. */
const usualPiece = 1 << 20;

export function joinBytes(parts: readonly Uint8Array[]): Uint8Array {
	if (parts.length === 1) return parts[0]!;
	let size = 0;
	for (const part of parts) size += part.length;
	const joined = new Uint8Array(size);
	let at = 0;
	for (const part of parts) {
		joined.set(part, at);
		at += part.length;
	}
	return joined;
}

/** Names of the classes in Proton that differ from the names of the formats. */
const classNames: Readonly<Record<string, string>> = {
	Values: "ValuesBlockInputFormat",
	Native: "Native",
	RowBinary: "BinaryRowInputFormat",
	MsgPack: "MagPackRowInputFormat",
	JSONColumns: "JSONColumnsBlockInputFormatBase",
	JSONCompactColumns: "JSONColumnsBlockInputFormatBase",
	JSONColumnsWithMetadata: "JSONColumnsBlockInputFormatBase",
	JSONObjectEachRow: "JSONObjectEachRowInputFormat",
	Arrow: "ArrowBlockInputFormat",
	ArrowStream: "ArrowBlockInputFormat",
	ORC: "ORCBlockInputFormat",
	Parquet: "ParquetBlockInputFormat",
	ProtobufList: "ProtobufListInputFormat",
};

/** What messages say about who has read the rows. */
export function readerName(format: string, isInPieces: boolean): string {
	// These are read by one thread in any case.
	if (isInPieces && format !== "Values" && format !== "Native") return "ParallelParsingBlockInputFormat";
	const name = format
		.replace(/WithNames(AndTypes)?$/, "")
		.replace(/^(TSV|TabSeparated)(Raw)?$/, "TabSeparated")
		.replace(/Strings/, "");
	return classNames[name] ?? `${name}RowInputFormat`;
}

/**
 * Reads data in a format. They can be there as a whole, or come in chunks that end anywhere, from the network or from files.
 * Only what one block needs is kept in memory, except for formats that are one document. The blocks get `max_insert_block_size` rows.
 */
export async function* readBlocks(
	name: string,
	header: Header,
	source: Uint8Array | Iterable<Uint8Array> | AsyncIterable<Uint8Array>,
	settings: FormatSettings,
	options: ReadOptions = {},
): AsyncGenerator<InputBlock, void, undefined> {
	const { findRowsEnd } = findFormat(name);
	const isInPieces = options.isInPieces ?? (findRowsEnd !== undefined && settings.parallelParsing);
	const reader = readerName(name, isInPieces);
	const format = createInput(name, header, settings, { ...options, isInPieces });
	try {
		yield* readWith(format, name, source, options, reader);
	} finally {
		format.close();
	}
}

async function* readWith(
	format: InputFormat,
	name: string,
	source: Uint8Array | Iterable<Uint8Array> | AsyncIterable<Uint8Array>,
	options: ReadOptions,
	reader: string,
): AsyncGenerator<InputBlock, void, undefined> {
	const { settings } = format;
	const { isInPieces } = format.params;
	const { findRowsEnd } = findFormat(name);
	if (source instanceof Uint8Array) {
		yield* readPiece(format, new ByteReader(source), true, reader);
		return;
	}
	const { pieceSize = usualPiece, bufferSize } = options;
	let parts: Uint8Array[] = [];
	let size = 0;
	let wanted = pieceSize;
	let isFirst = true;
	/** Bytes that were read before those in `parts`. */
	let done = 0;
	const readerOf = (bytes: Uint8Array, end: number, isLast: boolean): ByteReader => {
		const input = new ByteReader(bytes, 0, end);
		if (bufferSize && !isInPieces) input.buffers = { size: bufferSize, start: done, end: isLast ? done + end : Number.POSITIVE_INFINITY };
		return input;
	};
	// The start of these is looked at before somebody decides who reads them.
	const isPeeked = isInPieces === true && peeked.has(name);
	for await (const chunk of tellingReader(source, reader, isPeeked)) {
		if (chunk.length === 0) continue;
		parts.push(chunk);
		size += chunk.length;
		if (size < wanted || !(findRowsEnd || format.isPartial)) continue;
		const bytes = joinBytes(parts);
		let end = findRowsEnd ? findRowsEnd(bytes, size, settings, isFirst) : size;
		if (end > 0) {
			const input = readerOf(bytes, end, false);
			yield* readPiece(format, input, false, reader);
			if (format.isPartial) end = input.position;
		}
		if (end > 0) isFirst = false;
		parts = end < size ? [bytes.subarray(end)] : [];
		// Without a whole row in it the piece has to become larger.
		wanted = end > 0 ? Math.max(pieceSize, 2 * (size - end)) : 2 * size;
		size -= end;
		done += end;
	}
	yield* readPiece(format, readerOf(joinBytes(parts), size, true), true, reader);
}

const peeked: ReadonlySet<string> = new Set(["JSONEachRow", "JSONStringsEachRow", "JSONAsString", "JSONAsObject"]);

/** Errors of the source say who was reading. */
async function* tellingReader(
	source: Iterable<Uint8Array> | AsyncIterable<Uint8Array>,
	reader: string,
	isPeeked: boolean,
): AsyncGenerator<Uint8Array, void> {
	let isFirst = isPeeked;
	try {
		for await (const chunk of source) {
			yield chunk;
			isFirst = false;
		}
	} catch (error) {
		throw isFirst ? error : toDbError(error).addMessage(`While executing ${reader}`);
	}
}

async function* readPiece(
	format: InputFormat,
	input: ByteReader,
	isLast: boolean,
	reader: string,
): AsyncGenerator<InputBlock, void, undefined> {
	for (let isFirst = true; ; isFirst = false) {
		let block: InputBlock | undefined;
		try {
			if (isFirst) format.feed(input, isLast);
			const result = format.read();
			block = result instanceof Promise ? await result : result;
		} catch (error) {
			throw toDbError(error).addMessage(`While executing ${reader}`);
		}
		if (!block) return;
		yield block;
	}
}

/** Reads data that are in memory. Expressions in `VALUES` work only if the function that computes them does not wait for anything. */
export function* readBlocksSync(
	name: string,
	header: Header,
	data: Uint8Array,
	settings: FormatSettings,
	params: InputParams = {},
): Generator<InputBlock, void, undefined> {
	const isInPieces = findFormat(name).findRowsEnd !== undefined && settings.parallelParsing;
	const format = createInput(name, header, settings, { isInPieces, ...params });
	format.feed(new ByteReader(data));
	try {
		for (;;) {
			const block = format.read();
			if (block instanceof Promise) throw new DbError("NOT_IMPLEMENTED", `Expressions in format ${name} cannot be computed here`);
			if (!block) return;
			yield block;
		}
	} finally {
		format.close();
	}
}
