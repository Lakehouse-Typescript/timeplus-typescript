import type { Value } from "../../columns/index.ts";
import { Block, type Header } from "../../common/block.ts";
import { type DataType, TupleType, types } from "../../types/index.ts";
import type { DataPart } from "./part.ts";
import type { PartSchema } from "./schema.ts";

/** Says of each row whether it is still there. Parts have it if some of their rows were deleted. */
export const ROW_EXISTS = "_row_exists";

const partitionType = ({ partitionTypes }: PartSchema): DataType =>
	partitionTypes.length > 0 ? new TupleType(partitionTypes) : types.uint8;

/** Columns that can be read from every table without being in its definition. */
export const virtualColumns = (schema: PartSchema): Header => [
	{ name: "_part", type: types.string },
	{ name: "_part_index", type: types.uint64 },
	{ name: "_part_uuid", type: types.uuid },
	{ name: "_partition_id", type: types.string },
	{ name: "_partition_value", type: partitionType(schema) },
	{ name: "_sample_factor", type: types.float64 },
	{ name: "_part_offset", type: types.uint64 },
	{ name: "_tp_shard", type: types.int32 },
	{ name: ROW_EXISTS, type: types.uint8 },
];

/** The value of a text with 32 digits: the first half stands in the lower bits. */
function uuidValue(text = "00000000-0000-0000-0000-000000000000"): bigint {
	const digits = text.replaceAll("-", "");
	return (BigInt(`0x${digits.slice(16)}`) << 64n) | BigInt(`0x${digits.slice(0, 16)}`);
}

const ofParts = ["_part", "_partition_id", "_part_uuid", "_partition_value"];

/** Names of columns that have one value in all rows of a part, whatever the query is. */
export const partColumns: ReadonlySet<string> = new Set(ofParts);

export function valueOfPart(name: string, part: DataPart): Value {
	const { parent = part } = part;
	switch (name) {
		case "_part":
			return parent.name.toString();
		case "_partition_id":
			return parent.name.partition;
		case "_part_uuid":
			return uuidValue(parent.content.uuid);
		default:
			return [...parent.content.partition];
	}
}

/** One row for each part, with the columns of {@link partColumns} that the table has. */
export function describeParts(parts: readonly DataPart[], schema: PartSchema): Block {
	const names = schema.partitionTypes.length > 0 ? ofParts : ofParts.slice(0, -1);
	const columns = virtualColumns(schema).filter(({ name }) => names.includes(name));
	return new Block(
		columns.map(({ name, type }) => ({ name, type, column: type.columnOf(parts.map((part) => valueOfPart(name, part))) })),
		parts.length,
	);
}
