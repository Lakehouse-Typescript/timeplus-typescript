import { Block, type Header } from "../../common/block.ts";
import type { QueryContext } from "../../interpreter/context.ts";
import type { Files } from "../files.ts";
import { addComputed } from "./blocks.ts";
import { splitByPartition, writeRows } from "./insert.ts";
import { MinMaxIndex } from "./minmax.ts";
import type { DataPart } from "./part.ts";
import type { PartName } from "./part-name.ts";
import { uncompressed } from "./part-output.ts";
import { readWholePart } from "./part-reader.ts";
import type { PartStore } from "./part-store.ts";
import type { PartSchema } from "./schema.ts";
import type { LoggedPart } from "./write-ahead-log.ts";

/** All rows of a part, with the columns that it has. */
export function rowsOfPart(part: DataPart, context: QueryContext): Block {
	const { columns } = part.schema.metadata;
	if (part.rows === 0) {
		return new Block(
			part.columns.map((column) => ({ ...column, column: column.type.createColumn() })),
			0,
		);
	}
	return readWholePart(
		part,
		part.columns.map(({ name }) => name),
		{ columns, context, others: part.columns.filter(({ name }) => !columns.get(name)) },
	);
}

const withKeys = (block: Block, schema: PartSchema): Block =>
	schema.keyActions(schema.indexes).reduce((all, actions) => addComputed(actions, all), block);

/** Writes a part that is in memory to the disk. */
export function flushPart(part: DataPart, files: Files, path: string, context: QueryContext): DataPart {
	const { name, schema, columns, content } = part;
	const { partition, ranges, uuid, sequences } = content;
	const rows = withKeys(rowsOfPart(part, context), schema);
	const place = { files, path, name, inMemory: false, sparse: false };
	return writeRows(rows, { ...place, schema, context, columns, partition, ranges, uuid, sequences });
}

/** Makes a part in memory from what was kept in the log. */
export function partOfLog(
	{ name, block, uuid, sequences }: Omit<LoggedPart, "name"> & { readonly name: PartName },
	{ memory, folder, schema }: PartStore,
	context: QueryContext,
): DataPart {
	const columns: Header = block.columns.map((column) => ({ name: column.name, type: column.type }));
	const ranges = new MinMaxIndex();
	ranges.update(schema.partitionColumns.map((column) => block.find(column.name)!.column));
	const { partition } = splitByPartition(block, schema, 0)[0]!;
	const place = { files: memory, path: `${folder}/${name}`, name, inMemory: true };
	const rows = withKeys(block, schema);
	return writeRows(rows, { ...place, schema, context, columns, partition, ranges, uuid, sequences, codec: uncompressed });
}
