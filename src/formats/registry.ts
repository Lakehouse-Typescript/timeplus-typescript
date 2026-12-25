import type { Header } from "../common/block.ts";
import type { ByteString } from "../common/bstr.ts";
import { DbError } from "../common/errors.ts";
import type { FormatSettings } from "../serialization/index.ts";
import type { InputFormat, InputParams } from "./input-format.ts";
import type { OutputFormat } from "./output-format.ts";
import type { SchemaReader } from "./schema-reader.ts";

/** What a format can do. */
export interface Format {
	readonly name: string;
	readonly createOutput?: (header: Header, settings: FormatSettings) => OutputFormat;
	/** Fetches what an output needs before it is made, from a server for example. */
	readonly prepareOutput?: (settings: FormatSettings) => Promise<void>;
	/** False if nothing can be written behind a finished output, for example because it is one document. */
	readonly canAppend?: (settings: FormatSettings) => boolean;
	readonly createInput?: (header: Header, settings: FormatSettings, params: InputParams) => InputFormat;
	/**
	 * Finds the end of the last whole row in the first `end` bytes, or 0 if there is none. Formats without it are read as a whole.
	 * If more bytes may never come `isLive` is true. Otherwise it may ask for more than it needs.
	 */
	readonly findRowsEnd?: (bytes: Uint8Array, end: number, settings: FormatSettings, isFirst: boolean, isLive?: boolean) => number;
	readonly createSchemaReader?: (settings: FormatSettings) => SchemaReader;
	/** The columns do not depend on the data. */
	readonly hasFixedColumns?: boolean;
	/** True if the input can find columns by their names, so that it need not be asked for all of them. */
	readonly canReadSomeColumns?: (settings: FormatSettings) => boolean;
	/** Throws if a text is no schema for the format. Only formats with files of schemas have it. */
	readonly checkSchema?: (schema: ByteString) => void;
}

const formats = new Map<string, Format>();

/** Adds a format, or more abilities to one that is known. */
export function registerFormat(name: string, abilities: Omit<Format, "name">): void {
	formats.set(name, { ...formats.get(name), ...abilities, name });
}

/** Finds a format by its name, in which upper and lower case matter. */
export function findFormat(name: string): Format {
	const format = formats.get(name);
	if (!format) throw new DbError("UNKNOWN_FORMAT", `Unknown format ${name}`);
	return format;
}

/** Finds a format that has files of schemas. */
export function requireSchemaFormat(name: string): Format & Required<Pick<Format, "checkSchema">> {
	const format = findFormat(name);
	const { checkSchema } = format;
	if (!checkSchema) throw new DbError("UNKNOWN_FORMAT_SCHEMA_TYPE", `Format schema type ${name} is not supported`);
	return { ...format, checkSchema };
}

/** All formats in the order of their names. */
export function allFormats(): Format[] {
	return [...formats.values()].sort((a, b) => (a.name < b.name ? -1 : 1));
}

export function isOutputFormat(name: string): boolean {
	return formats.get(name)?.createOutput !== undefined;
}

/** Has to be done before {@link createOutput} if the settings can name a server with schemas. */
export async function prepareOutput(name: string, settings: FormatSettings): Promise<void> {
	await findFormat(name).prepareOutput?.(settings);
}

/** Makes an output that turns blocks with this header into bytes. */
export function createOutput(name: string, header: Header, settings: FormatSettings): OutputFormat {
	const { createOutput: create } = findFormat(name);
	if (!create) throw new DbError("FORMAT_IS_NOT_SUITABLE_FOR_OUTPUT", `Format ${name} is not suitable for output (with processors)`);
	return create(header, settings);
}

export function isInputFormat(name: string): boolean {
	return formats.get(name)?.createInput !== undefined;
}

/** Makes an input that turns bytes into blocks with this header. Most callers want `readBlocks` instead. */
export function createInput(name: string, header: Header, settings: FormatSettings, params: InputParams = {}): InputFormat {
	const { createInput: create } = findFormat(name);
	if (!create) throw new DbError("FORMAT_IS_NOT_SUITABLE_FOR_INPUT", `Format ${name} is not suitable for input (with processors)`);
	return create(header, settings, params);
}

/** What an answer over HTTP says about its content. */
export function contentTypeOf(name: string, header: Header, settings: FormatSettings): string {
	return createOutput(name, header, settings).contentType;
}

/** Endings of file names besides the names of the formats themselves. */
const extensions = new Map([
	["ndjson", "JSONEachRow"],
	["md", "Markdown"],
	["bin", "RowBinary"],
	["pb", "Protobuf"],
	["capnp", "CapnProto"],
	["messagepack", "MsgPack"],
]);

/** The format that the name of a file tells of, as in `data.csv.gz`; undefined if it tells of none. */
export function formatOfFile(fileName: string): string | undefined {
	const name = fileName.replace(/\.(gz|gzip|deflate|br|brotli|xz|lzma|zst|zstd|lz4|bz2|snappy)$/i, "");
	const point = name.lastIndexOf(".");
	if (point < 0) return undefined;
	const extension = name.slice(point + 1).toLowerCase();
	return extensions.get(extension) ?? allFormats().find((format) => format.name.toLowerCase() === extension)?.name;
}

/** Like {@link formatOfFile}, but it is an error if the name does not tell. */
export function requireFormatOfFile(fileName: string): string {
	const format = formatOfFile(fileName);
	if (format) return format;
	const point = fileName.lastIndexOf(".");
	if (point < 0) throw new DbError("BAD_ARGUMENTS", `Cannot find file extension name for '${fileName}'`);
	const extension = fileName.slice(point + 1).toLowerCase();
	throw new DbError("BAD_ARGUMENTS", `Cannot determine the file format by it's extension '${extension}'`);
}
