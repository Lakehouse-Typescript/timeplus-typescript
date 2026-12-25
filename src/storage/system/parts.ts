import { ColumnString } from "../../columns/index.ts";
import type { QueryContext } from "../../interpreter/context.ts";
import { formatNode } from "../../parser/index.ts";
import type { SubstreamPath } from "../../serialization/serialization.ts";
import { type DateTime64Type, isTuple } from "../../types/index.ts";
import { subcolumnsOf } from "../../types/subcolumns.ts";
import type { ColumnDescription } from "../columns.ts";
import { type DataPart, fileOfStream, type StoredSize } from "../mergetree/part.ts";
import type { MergeTreeTable } from "../mergetree/table.ts";
import type { TtlTimes } from "../mergetree/ttl-info.ts";
import { fullPath, mergeTrees } from "./catalog-items.ts";
import { partComments, projectionPartComments } from "./part-comments.ts";
import { type Cell, defineTable, type SystemColumns } from "./system-table.ts";

/** `system.parts` and its relatives. */

interface PartItem {
	readonly table: MergeTreeTable;
	readonly part: DataPart;
	/** For the tables with a row for each column. */
	readonly column?: ColumnItem;
}

interface ColumnItem {
	readonly name: string;
	readonly position: number;
	/** As the table has it now. */
	readonly described: ColumnDescription | undefined;
}

const NO_TRANSACTION = [0n, 0n, 0n];
/** The transaction for all that happens outside of transactions, and its hash. */
const PREHISTORIC = [1n, 1n, 0n];
const PREHISTORIC_HASH = 15317705874040209379n;

/** Projections are as active as the part that they are in. */
const stateOf = ({ part }: PartItem) => (part.parent ?? part).state;
const isActive = (item: PartItem): boolean => stateOf(item) === "active";
const camelCase = (name: string): string => name.replace(/(?:^|_)(\w)/g, (_, letter: string) => letter.toUpperCase());

/** The first and the last day or second of a part, in milliseconds, if just one column of the partition key has such a type. */
function rangeOf({ content, schema }: DataPart, kind: "date" | "time"): [first: number, last: number] {
	const columns = schema.partitionColumns.map(({ type }) => type);
	const days = [...columns.keys()].filter((i) => columns[i]!.id === "date");
	const times = [...columns.keys()].filter((i) => columns[i]!.id === "datetime" || columns[i]!.id === "datetime64");
	const places = kind === "date" ? days : days.length === 0 ? times : [];
	if (places.length !== 1 || !content.ranges.filled) return [0, 0];
	const type = columns[places[0]!]!;
	const range = content.ranges.ranges[places[0]!];
	const unit = kind === "date" ? 86_400_000 : type.id === "datetime" ? 1000 : 1000 / 10 ** (type as DateTime64Type).scale;
	return [Number(range?.left ?? 0) * unit, Number(range?.right ?? 0) * unit];
}

/** Bytes of the files of all indexes that skip granules. */
function indexSize({ content: { checksums } }: DataPart): StoredSize {
	const total: StoredSize = { compressed: 0, uncompressed: 0, marks: 0 };
	for (const [name, { size, uncompressed }] of checksums.entries()) {
		if (!name.startsWith("skp_idx_")) continue;
		if (/\.idx2?$/.test(name)) {
			total.compressed += size;
			total.uncompressed += uncompressed?.size ?? 0;
		} else total.marks += size;
	}
	return total;
}

type TtlKind = "moves" | "recompression" | "group_by" | "rows_where";

/** The three arrays with the times of one kind of `TTL`. */
function ttlColumns(name: string, kind: TtlKind): SystemColumns<PartItem> {
	const list =
		(cell: (expression: string, times: TtlTimes) => Cell) =>
		({ part }: PartItem) =>
			[...part.content.ttl[kind]].sort(([a], [b]) => (a < b ? -1 : 1)).map(([expression, times]) => cell(expression, times));
	return {
		[`${name}.expression`]: ["array(string)", list((expression) => expression)],
		[`${name}.min`]: ["array(datetime)", list((_, { min }) => min * 1000)],
		[`${name}.max`]: ["array(datetime)", list((_, { max }) => max * 1000)],
	};
}

const partName = ({ parent, name, path }: DataPart): string =>
	parent ? path.slice(path.lastIndexOf("/") + 1, -".proj".length) : name.toString();

/** Nothing before the key is needed. Texts count with the zero that Proton puts behind them. */
const keyBytes = ({ part }: PartItem): number =>
	(part.loadedIndex ?? []).reduce((total, column) => total + column.byteSize() + (column instanceof ColumnString ? column.size : 0), 0);

const partColumns: SystemColumns<PartItem> = {
	partition: ["string", ({ part }) => (part.parent ?? part).partitionText],
	name: ["string", ({ part }) => partName(part)],
	uuid: ["uuid", ({ part }) => part.content.uuid],
	part_type: ["string", ({ part }) => part.type],
	active: ["uint8", isActive],
	marks: ["uint64", ({ part }) => part.granularity.marks],
	rows: ["uint64", ({ part }) => part.rows],
	bytes_on_disk: ["uint64", ({ part }) => part.bytes],
	data_compressed_bytes: ["uint64", ({ part }) => part.totalSize.compressed],
	data_uncompressed_bytes: ["uint64", ({ part }) => part.totalSize.uncompressed],
	marks_bytes: ["uint64", ({ part }) => part.totalSize.marks],
	secondary_indices_compressed_bytes: ["uint64", ({ part }) => indexSize(part).compressed],
	secondary_indices_uncompressed_bytes: ["uint64", ({ part }) => indexSize(part).uncompressed],
	secondary_indices_marks_bytes: ["uint64", ({ part }) => indexSize(part).marks],
	modification_time: ["datetime", ({ part }) => part.modified],
	remove_time: ["datetime", ({ part }) => part.removed],
	refcount: ["uint32", ({ part }) => part.readers + 1],
	min_date: ["date", ({ part }) => rangeOf(part.parent ?? part, "date")[0]],
	max_date: ["date", ({ part }) => rangeOf(part.parent ?? part, "date")[1]],
	min_time: ["datetime", ({ part }) => rangeOf(part.parent ?? part, "time")[0]],
	max_time: ["datetime", ({ part }) => rangeOf(part.parent ?? part, "time")[1]],
	partition_id: ["string", ({ part }) => (part.parent ?? part).name.partition],
	min_block_number: ["int64", ({ part }) => (part.parent ?? part).name.minBlock],
	max_block_number: ["int64", ({ part }) => (part.parent ?? part).name.maxBlock],
	level: ["uint32", ({ part }) => (part.parent ?? part).name.level],
	data_version: ["uint64", ({ part }) => (part.parent ?? part).name.dataVersion],
	primary_key_bytes_in_memory: ["uint64", keyBytes],
	primary_key_bytes_in_memory_allocated: ["uint64", keyBytes],
	is_frozen: ["uint8", ({ part }) => part.frozen],
	database: ["string", ({ table }) => table.id.database],
	table: ["string", ({ table }) => table.id.name],
	engine: ["string", ({ table }) => table.engine],
	disk_name: ["string", ({ part }, { engine }) => (part.inMemory ? "" : engine.disks.diskOf(part.files).name)],
	path: ["string", ({ part }) => (part.inMemory ? "" : `${fullPath(part.files, part.path)}/`)],
	hash_of_all_files: ["string", ({ part }) => part.content.checksums.totals().all],
	hash_of_uncompressed_files: ["string", ({ part }) => part.content.checksums.totals().uncompressed],
	uncompressed_hash_of_compressed_files: ["string", ({ part }) => part.content.checksums.totals().insideCompressed],
	delete_ttl_info_min: ["datetime", ({ part }) => part.content.ttl.table.min * 1000],
	delete_ttl_info_max: ["datetime", ({ part }) => part.content.ttl.table.max * 1000],
	...ttlColumns("move_ttl_info", "moves"),
	default_compression_codec: ["string", ({ part }) => part.content.codec.codec.description.map((node) => formatNode(node)).join(", ")],
	...ttlColumns("recompression_ttl_info", "recompression"),
	...ttlColumns("group_by_ttl_info", "group_by"),
	...ttlColumns("rows_where_ttl_info", "rows_where"),
	projections: ["array(string)", ({ part }) => [...part.content.projections.keys()].sort()],
	visible: ["uint8", isActive],
	creation_tid: ["tuple(uint64, uint64, uuid)", () => PREHISTORIC],
	removal_tid_lock: ["uint64", (item) => (isActive(item) ? 0n : PREHISTORIC_HASH)],
	removal_tid: ["tuple(uint64, uint64, uuid)", (item) => (isActive(item) ? NO_TRANSACTION : PREHISTORIC)],
	// Parts that were there when the server started count as made by that transaction.
	creation_csn: ["uint64", ({ part }, { engine }) => (part.modified < engine.startTime ? 1n : 0n)],
	removal_csn: ["uint64"],
	has_lightweight_delete: ["uint8", ({ part }) => part.hasDeletedRows],
	last_removal_attemp_time: ["datetime"],
	removal_state: [
		"string",
		(item) => (isActive(item) ? "Cleanup thread hasn't seen this part yet" : "Part hasn't reached removal time yet"),
	],
};

const NO_SIZE: StoredSize = { compressed: 0, uncompressed: 0, marks: 0 };
const columnSize = ({ part, column }: PartItem): StoredSize => part.columnSizes.get(column!.name) ?? NO_SIZE;

/** How a subcolumn is called whose values are in a stream. */
function subcolumnName(path: SubstreamPath): string {
	const names: string[] = [];
	let level = 0;
	for (const step of path) {
		if (step.kind === "array_elements") level++;
		else if (step.kind === "array_sizes") names.push(`size${level}`);
		else if (step.kind === "null_map") names.push("null");
		else if (step.kind === "tuple_element") names.push(step.name!);
	}
	return names.join(".");
}

interface SubcolumnItem {
	readonly name: string;
	readonly type: string;
	readonly isSparse: boolean;
	readonly size: StoredSize;
}

/** The parts of a column that have files of their own. Tuples do not count, only what is in them. */
function subcolumns({ part, column }: PartItem): SubcolumnItem[] {
	const { name, type } = part.column(column!.name)!;
	const files = new Map<string, string>();
	part.serialization({ name, type }).streams([], (path) => {
		const file = fileOfStream(name, path, part.content.checksums);
		if (file && !path.some(({ kind }) => kind === "sparse_offsets")) files.set(subcolumnName(path), file);
	});
	const sparsity = part.content.sparsity.get(name);
	const isSparse = (path: string): boolean => {
		let [found, inner] = [sparsity, type];
		for (const step of path.split(".")) {
			if (!found?.elements || !isTuple(inner)) return false;
			const place = inner.names.indexOf(step);
			[found, inner] = [found.elements[place], inner.elements[place] ?? inner];
		}
		return found?.sparse ?? false;
	};
	return subcolumnsOf(type)
		.filter((subcolumn) => !isTuple(subcolumn.type))
		.map((subcolumn) => {
			const file = files.get(subcolumn.name);
			const size = file && !part.isCompact ? part.sizeOfFile(file) : NO_SIZE;
			return { name: subcolumn.name, type: subcolumn.type.name, isSparse: isSparse(subcolumn.name), size };
		});
}

const eachSubcolumn = (cell: (subcolumn: SubcolumnItem) => Cell) => (item: PartItem) => subcolumns(item).map(cell);

const columnColumns: SystemColumns<PartItem> = {
	column: ["string", ({ column }) => column!.name],
	type: ["string", ({ part, column }) => part.column(column!.name)!.type.name],
	column_position: ["uint64", ({ column }) => column!.position],
	default_kind: ["string", ({ column }) => (column!.described?.defaultExpression ? column!.described.defaultKind!.toUpperCase() : "")],
	default_expression: [
		"string",
		({ column }) => (column!.described?.defaultExpression ? formatNode(column!.described.defaultExpression) : ""),
	],
	column_bytes_on_disk: ["uint64", (item) => columnSize(item).compressed + columnSize(item).marks],
	column_data_compressed_bytes: ["uint64", (item) => columnSize(item).compressed],
	column_data_uncompressed_bytes: ["uint64", (item) => columnSize(item).uncompressed],
	column_marks_bytes: ["uint64", (item) => columnSize(item).marks],
};

const subcolumnColumns: SystemColumns<PartItem> = {
	serialization_kind: ["string", ({ part, column }) => (part.content.sparsity.get(column!.name)?.sparse ? "Sparse" : "Default")],
	"subcolumns.names": ["array(string)", eachSubcolumn(({ name }) => name)],
	"subcolumns.types": ["array(string)", eachSubcolumn(({ type }) => type)],
	"subcolumns.serializations": ["array(string)", eachSubcolumn(({ isSparse }) => (isSparse ? "Sparse" : "Default"))],
	"subcolumns.bytes_on_disk": ["array(uint64)", eachSubcolumn(({ size }) => size.compressed + size.marks)],
	"subcolumns.data_compressed_bytes": ["array(uint64)", eachSubcolumn(({ size }) => size.compressed)],
	"subcolumns.data_uncompressed_bytes": ["array(uint64)", eachSubcolumn(({ size }) => size.uncompressed)],
	"subcolumns.marks_bytes": ["array(uint64)", eachSubcolumn(({ size }) => size.marks)],
};

/** The same columns for the part that a projection is in. */
const parentColumns: SystemColumns<PartItem> = Object.fromEntries(
	["name", "uuid", "part_type", "marks", "rows", "bytes_on_disk", "data_compressed_bytes", "data_uncompressed_bytes", "marks_bytes"].map(
		(name) => {
			const [type, cell] = partColumns[name]!;
			return [`parent_${name}`, [type, (item, context) => cell!({ ...item, part: item.part.parent! }, context)]];
		},
	),
);

/** Parts whose projections are broken are not used at all, so there is none here. */
const brokenColumns: SystemColumns<PartItem> = { is_broken: ["uint8"], exception_code: ["int32"], exception: ["string"] };

const all = { ...partColumns, ...parentColumns, ...columnColumns, ...subcolumnColumns, ...brokenColumns };
const pick = (names: string): SystemColumns<PartItem> => Object.fromEntries(names.split(/\s+/).map((name) => [name, all[name]!]));

/** Parts of all tables, also those that were replaced already. */
function* parts(context: QueryContext): Generator<PartItem, void> {
	for (const table of mergeTrees(context)) {
		const { active, outdated } = table.store.parts;
		for (const part of [...active, ...outdated].sort((a, b) => a.name.compare(b.name))) yield { table, part };
	}
}

function* projectionParts(context: QueryContext): Generator<PartItem, void> {
	for (const { table, part } of parts(context)) {
		for (const projection of part.content.projections.values()) yield { table, part: projection };
	}
}

function* columnsOf(items: Iterable<PartItem>): Generator<PartItem, void> {
	for (const { table, part } of items) {
		const { columns } = part.parent ? part.schema.metadata : table.metadata;
		for (const [i, { name }] of part.columns.entries()) {
			yield { table, part, column: { name, position: i + 1, described: columns.get(name) } };
		}
	}
}

const shared = {
	aliases: { bytes: ["uint64", "bytes_on_disk"], marks_size: ["uint64", "marks_bytes"], part_name: ["string", "name"] },
	virtuals: { _state: ["string", (item: PartItem) => camelCase(stateOf(item))] },
	filterBy: ["database", "table", "engine", "active", "name", "partition", "partition_id", "column"],
} as const;

export const partTables = [
	defineTable<PartItem>({
		name: "parts",
		columns: pick(`partition name uuid part_type active marks rows bytes_on_disk data_compressed_bytes data_uncompressed_bytes
			marks_bytes secondary_indices_compressed_bytes secondary_indices_uncompressed_bytes secondary_indices_marks_bytes
			modification_time remove_time refcount min_date max_date min_time max_time partition_id min_block_number
			max_block_number level data_version primary_key_bytes_in_memory primary_key_bytes_in_memory_allocated is_frozen
			database table engine disk_name path hash_of_all_files hash_of_uncompressed_files
			uncompressed_hash_of_compressed_files delete_ttl_info_min delete_ttl_info_max move_ttl_info.expression
			move_ttl_info.min move_ttl_info.max default_compression_codec recompression_ttl_info.expression
			recompression_ttl_info.min recompression_ttl_info.max group_by_ttl_info.expression group_by_ttl_info.min
			group_by_ttl_info.max rows_where_ttl_info.expression rows_where_ttl_info.min rows_where_ttl_info.max projections
			visible creation_tid removal_tid_lock removal_tid creation_csn removal_csn has_lightweight_delete
			last_removal_attemp_time removal_state`),
		comments: partComments,
		...shared,
		items: parts,
	}),
	defineTable<PartItem>({
		name: "parts_columns",
		columns: pick(`partition name uuid part_type active marks rows bytes_on_disk data_compressed_bytes data_uncompressed_bytes
			marks_bytes modification_time remove_time refcount min_date max_date min_time max_time partition_id min_block_number
			max_block_number level data_version primary_key_bytes_in_memory primary_key_bytes_in_memory_allocated database table
			engine disk_name path column type column_position default_kind default_expression column_bytes_on_disk
			column_data_compressed_bytes column_data_uncompressed_bytes column_marks_bytes serialization_kind subcolumns.names
			subcolumns.types subcolumns.serializations subcolumns.bytes_on_disk subcolumns.data_compressed_bytes
			subcolumns.data_uncompressed_bytes subcolumns.marks_bytes`),
		...shared,
		items: (context) => columnsOf(parts(context)),
	}),
	defineTable<PartItem>({
		name: "projection_parts",
		columns: pick(`partition name part_type parent_name parent_uuid parent_part_type active marks rows bytes_on_disk
			data_compressed_bytes data_uncompressed_bytes marks_bytes parent_marks parent_rows parent_bytes_on_disk
			parent_data_compressed_bytes parent_data_uncompressed_bytes parent_marks_bytes modification_time remove_time refcount
			min_date max_date min_time max_time partition_id min_block_number max_block_number level data_version
			primary_key_bytes_in_memory primary_key_bytes_in_memory_allocated is_frozen database table engine disk_name path
			hash_of_all_files hash_of_uncompressed_files uncompressed_hash_of_compressed_files delete_ttl_info_min
			delete_ttl_info_max move_ttl_info.expression move_ttl_info.min move_ttl_info.max default_compression_codec
			recompression_ttl_info.expression recompression_ttl_info.min recompression_ttl_info.max group_by_ttl_info.expression
			group_by_ttl_info.min group_by_ttl_info.max rows_where_ttl_info.expression rows_where_ttl_info.min
			rows_where_ttl_info.max is_broken exception_code exception`),
		comments: projectionPartComments,
		...shared,
		items: projectionParts,
	}),
	defineTable<PartItem>({
		name: "projection_parts_columns",
		columns: pick(`partition name part_type parent_name parent_uuid parent_part_type active marks rows bytes_on_disk
			data_compressed_bytes data_uncompressed_bytes marks_bytes parent_marks parent_rows parent_bytes_on_disk
			parent_data_compressed_bytes parent_data_uncompressed_bytes parent_marks_bytes modification_time remove_time refcount
			min_date max_date min_time max_time partition_id min_block_number max_block_number level data_version
			primary_key_bytes_in_memory primary_key_bytes_in_memory_allocated database table engine disk_name path column type
			column_position default_kind default_expression column_bytes_on_disk column_data_compressed_bytes
			column_data_uncompressed_bytes column_marks_bytes`),
		...shared,
		items: (context) => columnsOf(projectionParts(context)),
	}),
];
