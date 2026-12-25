import { createReadStream } from "node:fs";
import type { Block, Header } from "../common/block.ts";
import { decodeUtf8 } from "../common/bstr.ts";
import { DbError } from "../common/errors.ts";
import { formatSettingsFrom } from "../formats/index.ts";
import { readBlocks } from "../formats/read-blocks.ts";
import type { QueryContext } from "../interpreter/context.ts";
import { inputParams } from "../interpreter/input-params.ts";
import { headerOfStructure } from "../server/external-tables.ts";
import type { GivenOptions } from "./options.ts";
import type { StandardInput } from "./stdin.ts";

/** A table that a client sends along with a query: `--external --file=… --structure=…` */
export interface ExternalTable {
	readonly name: string;
	/** A path, or `-` for the standard input. */
	readonly file: string;
	readonly format: string;
	readonly header: Header;
}

export function externalTableOf(options: GivenOptions): ExternalTable {
	const last = (name: string): string | undefined => options.get(name)?.at(-1);
	const file = last("file");
	if (file === undefined) throw new DbError("BAD_ARGUMENTS", "--file field have not been provided for external table");
	const header = headerOfStructure(last("structure"), last("types"));
	if (!header) throw new DbError("BAD_ARGUMENTS", "Neither --structure nor --types have not been provided for external table");
	return { name: last("name") ?? "_data", file, format: last("format") ?? "TabSeparated", header };
}

/** The rows of a table, read as they are sent. */
export async function* rowsOfExternalTable(table: ExternalTable, input: StandardInput, context: QueryContext): AsyncGenerator<Block, void> {
	const source = table.file === "-" ? input : createReadStream(decodeUtf8(table.file));
	const settings = formatSettingsFrom(context.settings);
	for await (const { block } of readBlocks(table.format, table.header, source, settings, inputParams(context))) yield block;
}
