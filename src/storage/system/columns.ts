import type { QueryContext } from "../../interpreter/context.ts";
import { formatNode } from "../../parser/index.ts";
import { type DataType, type DateTime64Type, type DecimalType, type FixedStringType, isNullable } from "../../types/index.ts";
import type { ColumnDescription } from "../columns.ts";
import type { StoredSize } from "../mergetree/part.ts";
import type { IndexDescription, KeyDescription, Table } from "../table.ts";
import { allTables, isMergeTree, maySee, mergeTreesOf, visibleTables } from "./catalog-items.ts";
import { defineTable } from "./system-table.ts";

/** `system.columns` and `system.data_skipping_indices`. */

/** A column of a table, with what all columns of the table have in common. */
interface ColumnItem {
	readonly table: Table;
	/** Empty for temporary tables. */
	readonly database: string;
	readonly column: ColumnDescription;
	readonly position: number;
	readonly type: DataType;
	readonly isIn: (key: KeyDescription | undefined) => boolean;
	readonly size: () => StoredSize | undefined;
}

/** Sums the sizes of columns in all parts that queries read. */
function columnSizes(table: Table): Map<string, StoredSize> {
	const sizes = new Map<string, StoredSize>();
	if (!isMergeTree(table)) return sizes;
	for (const part of table.store.parts.active) {
		for (const [name, { compressed, uncompressed, marks }] of part.columnSizes) {
			const sum = sizes.get(name) ?? { compressed: 0, uncompressed: 0, marks: 0 };
			sizes.set(name, { compressed: sum.compressed + compressed, uncompressed: sum.uncompressed + uncompressed, marks: sum.marks + marks });
		}
	}
	return sizes;
}

function* columnsOf(table: Table, database: string): Generator<ColumnItem, void> {
	let sizes: Map<string, StoredSize> | undefined;
	let position = 0;
	for (const column of table.metadata.columns) {
		const { name, type } = column;
		const inner = isNullable(type) ? type.nested : type;
		const isIn: ColumnItem["isIn"] = (key) => key?.actions.requiredNames.includes(name) ?? false;
		yield { table, database, column, position: ++position, type: inner, isIn, size: () => (sizes ??= columnSizes(table)).get(name) };
	}
}

function* columns(context: QueryContext): Generator<ColumnItem, void> {
	const rights = "SHOW COLUMNS";
	const { access } = context.engine;
	const seesAll = maySee(context, rights);
	for (const table of allTables(context)) {
		const { database, name } = table.id;
		if (seesAll || maySee(context, rights, database, name)) yield* columnsOf(table, database);
		else {
			for (const item of columnsOf(table, database)) {
				if (access!.may(context, { rights, database, table: name, columns: [item.column.name] })) yield item;
			}
		}
	}
	for (const table of context.session.temporaryTables.values()) yield* columnsOf(table, "");
}

const isDecimal = ({ id }: DataType): boolean => id.startsWith("decimal");
/** Bits of an integer type. */
const bitsOf = ({ id }: DataType): number | undefined => (id === "bool" ? 8 : /^u?int\d+$/.test(id) ? Number(/\d+/.exec(id)) : undefined);

function timeDigits(type: DataType): number | null {
	if (type.id === "datetime64") return (type as DateTime64Type).scale;
	return type.id === "date" || type.id === "date32" || type.id === "datetime" ? 0 : null;
}

interface IndexItem {
	readonly table: Table;
	readonly index: IndexDescription;
}

/** Bytes of the files of one index in all parts that queries read. Streams do not tell. */
function indexSize({ table, index: { name } }: IndexItem, what: keyof StoredSize): number {
	if (!isMergeTree(table)) return 0;
	let total = 0;
	for (const { content } of table.store.parts.active) {
		for (const [file, { size, uncompressed }] of content.checksums.entries()) {
			if (!file.startsWith(`skp_idx_${name}.`)) continue;
			const isData = /\.idx2?$/.test(file);
			if (isData !== (what !== "marks")) continue;
			total += what === "uncompressed" ? (uncompressed?.size ?? 0) : size;
		}
	}
	return total;
}

export const columnTables = [
	defineTable<ColumnItem>({
		name: "columns",
		listsTables: true,
		processor: "Columns",
		columns: {
			database: ["string", ({ database }) => database],
			table: ["string", ({ table }) => table.id.name],
			name: ["string", ({ column }) => column.name],
			type: ["string", ({ column }) => column.type.name],
			position: ["uint64", ({ position }) => position],
			default_kind: ["string", ({ column }) => (column.defaultExpression ? column.defaultKind!.toUpperCase() : "")],
			default_expression: ["string", ({ column }) => (column.defaultExpression ? formatNode(column.defaultExpression) : "")],
			data_compressed_bytes: ["uint64", ({ size }) => size()?.compressed],
			data_uncompressed_bytes: ["uint64", ({ size }) => size()?.uncompressed],
			marks_bytes: ["uint64", ({ size }) => size()?.marks],
			comment: ["string", ({ column }) => column.comment],
			is_in_partition_key: ["uint8", ({ table, isIn }) => isIn(table.metadata.partitionKey)],
			is_in_sorting_key: ["uint8", ({ table, isIn }) => isIn(table.metadata.sortingKey)],
			is_in_primary_key: ["uint8", ({ table, isIn }) => isIn(table.metadata.primaryKey)],
			is_in_sampling_key: ["uint8", ({ table, isIn }) => isIn(table.metadata.samplingKey)],
			compression_codec: ["string", ({ column }) => (column.codec ? formatNode(column.codec) : "")],
			character_octet_length: ["nullable(uint64)", ({ type }) => (type.id === "fixed_string" ? (type as FixedStringType).width : null)],
			numeric_precision: ["nullable(uint64)", ({ type }) => bitsOf(type) ?? (isDecimal(type) ? (type as DecimalType).precision : null)],
			numeric_precision_radix: ["nullable(uint64)", ({ type }) => (isDecimal(type) ? 10 : bitsOf(type) ? 2 : null)],
			numeric_scale: ["nullable(uint64)", ({ type }) => (isDecimal(type) ? (type as DecimalType).scale : bitsOf(type) ? 0 : null)],
			datetime_precision: ["nullable(uint64)", ({ type }) => timeDigits(type)],
		},
		filterBy: ["database", "table", "name"],
		items: columns,
	}),
	defineTable<IndexItem>({
		name: "data_skipping_indices",
		processor: "DataSkippingIndices",
		columns: {
			database: ["string", ({ table }) => table.id.database],
			table: ["string", ({ table }) => table.id.name],
			name: ["string", ({ index }) => index.name],
			type: ["string", ({ index }) => index.type],
			expr: ["string", ({ index }) => index.expressions.map((expression) => formatNode(expression)).join(", ")],
			granularity: ["uint64", ({ index }) => index.granularity],
			data_compressed_bytes: ["uint64", (item) => indexSize(item, "compressed")],
			data_uncompressed_bytes: ["uint64", (item) => indexSize(item, "uncompressed")],
			marks: ["uint64", (item) => indexSize(item, "marks")],
		},
		filterBy: ["database", "table", "name"],
		*items(context) {
			for (const table of visibleTables(context)) {
				if (mergeTreesOf(table).length === 0) continue;
				for (const index of table.metadata.indexes ?? []) yield { table, index };
			}
		},
	}),
];
