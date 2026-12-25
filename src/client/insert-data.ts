import { createReadStream, existsSync, statSync } from "node:fs";
import type { Block } from "../common/block.ts";
import { decodeUtf8, encodeUtf8 } from "../common/bstr.ts";
import { chooseCompressionMethod, decompressStream } from "../common/compression/index.ts";
import { DbError, toDbError } from "../common/errors.ts";
import { formatSettingsFrom, requireFormatOfFile } from "../formats/index.ts";
import { readBlocks } from "../formats/read-blocks.ts";
import { endOfInlineValues } from "../formats/values-input.ts";
import { whenReady } from "../functions/not-ready.ts";
import type { QueryContext } from "../interpreter/context.ts";
import { inputParams } from "../interpreter/input-params.ts";
import type { InsertQuery } from "../parser/index.ts";
import { type ColumnDescription, ColumnsDescription } from "../storage/columns.ts";
import { CellDefaults } from "../storage/defaults.ts";
import { DiskFiles } from "../storage/disk-files.ts";
import { findUserFiles } from "../storage/user-files.ts";
import type { StandardInput } from "./stdin.ts";

/** The rows of an `INSERT`, which the client reads: from the text of the query, the standard input or files. */
export interface InsertData {
	readonly statement: InsertQuery;
	/** Text behind the query. */
	readonly inline: Uint8Array | undefined;
	/** More rows come from here. */
	readonly input: StandardInput | undefined;
	/** Columns that the server wants. */
	readonly sample: Block;
	/** All columns of the table, if the server has told them. */
	readonly columns: readonly ColumnDescription[];
	readonly context: QueryContext;
	readonly defaultFormat: string;
	readonly maxRows: number;
}

/** How many bytes behind a query are its rows. Those of `VALUES` can end with a semicolon, others end with the text. */
export function inlineEnd({ format }: InsertQuery, bytes: Uint8Array): number {
	return format === "Values" ? endOfInlineValues(bytes) || bytes.length : bytes.length;
}

type Source = Uint8Array | AsyncIterable<Uint8Array>;

async function* rowsOf(data: InsertData, format: string, source: Source, file?: string): AsyncGenerator<Block, void> {
	const { sample, columns, context, maxRows } = data;
	const header = sample.header;
	const description = columns.length > 0 ? new ColumnsDescription(columns) : ColumnsDescription.of(header);
	const cells = new CellDefaults(header, description, context);
	const settings = formatSettingsFrom(context.settings);
	const params = { ...inputParams(context), maxRows, ...(file !== undefined && { source: file }) };
	for await (const { block, missing } of readBlocks(format, header, source, settings, params)) {
		yield await whenReady(() => cells.fill(block, missing));
	}
}

/** Tells in an error where the rows came from. */
async function* withPlace(rows: AsyncIterable<Block>, place: string): AsyncGenerator<Block, void> {
	try {
		yield* rows;
	} catch (thrown) {
		throw toDbError(thrown).addMessage(`data for INSERT was parsed from ${place}`);
	}
}

/** All rows of an `INSERT`, one source after the other. */
export async function* insertRows(data: InsertData): AsyncGenerator<Block, void> {
	const { statement, inline, input, defaultFormat } = data;
	const { infile } = statement;
	const format = statement.format || (infile === undefined ? defaultFormat : requireFormatOfFile(infile));
	if (infile !== undefined) yield* withPlace(fileRows(data, format, infile), "file");
	else if (inline) yield* withPlace(rowsOf(data, format, inline), "query");
	if (input && !(await input.isAtEnd())) yield* withPlace(rowsOf(data, format, input, "(fd = 0)"), "stdin");
}

/** `FROM INFILE` takes names with patterns too. */
async function* fileRows(data: InsertData, format: string, path: string): AsyncGenerator<Block, void> {
	const { statement } = data;
	for (const file of findUserFiles({ files: new DiskFiles("/"), root: "", folder: encodeUtf8(process.cwd()), anywhere: true }, path)) {
		const name = decodeUtf8(file);
		if (!existsSync(name) || statSync(name).isDirectory()) throw new DbError("FILE_DOESNT_EXIST", `File ${file} doesn't exist`);
		const method = chooseCompressionMethod(file, statement.compression);
		const bytes = createReadStream(name, { highWaterMark: 1 << 20 });
		try {
			yield* rowsOf(data, format, method === "none" ? bytes : decompressStream(method, bytes), file);
		} catch (error) {
			throw toDbError(error).addMessage("While executing File");
		}
	}
}
