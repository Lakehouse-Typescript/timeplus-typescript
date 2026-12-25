import {
	type Column,
	ColumnFixedString,
	ColumnLowCardinality,
	ColumnNullable,
	ColumnString,
	ColumnVector,
	ColumnWide,
} from "../../columns/index.ts";
import { type DataType, removeLowCardinality, removeNullable } from "../../types/index.ts";
import {
	dictionaryTable,
	hashedTable,
	type KeyTable,
	nullableTable,
	numberTable,
	packedTable,
	serializedTable,
	smallPackedTable,
	stringTable,
} from "./key-table.ts";
import { cellsFor } from "./maps.ts";
import { fixedWidth, serializeKeys } from "./packing.ts";
import { QuickStringTable } from "./quick-strings.ts";

/** Keys of 128 bits and less, longest first, if all have sizes for which Proton moves them around. */
export function packedOrder(widths: readonly number[], total: number): number[] {
	const order = widths.map((_, i) => i);
	if (total > 16 || !widths.every((width) => [1, 2, 4, 8, 16].includes(width))) return order;
	return order.sort((a, b) => widths[b]! - widths[a]! || a - b);
}

function sum(widths: readonly number[]): number {
	return widths.reduce((total, width) => total + width, 0);
}

/** The widths of all keys, or nothing if one of them has none. */
function widthsOf(columns: readonly Column[]): number[] | undefined {
	const widths = columns.map(fixedWidth);
	return widths.every((width) => width > 0) ? widths : undefined;
}

const isSmallNumber = (column: Column): boolean => column instanceof ColumnVector;

/** The table for keys of `GROUP BY`. When states are merged that were grouped before, some tables have a `better` hash. */
export function aggregationTable(keys: readonly DataType[], better = false): KeyTable {
	const plain = keys.map(removeLowCardinality);
	const nullable = plain.some((type) => type.id === "nullable");
	const lowCardinality = keys.some((type) => type.id === "low_cardinality");
	const samples = plain.map((type) => removeNullable(type).createColumn());
	const widths = widthsOf(samples);
	const total = widths ? sum(widths) : 0;
	const [first] = samples;
	if (keys.length === 1) {
		const text = first!.kind === "string" || (first instanceof ColumnFixedString && removeNullable(plain[0]!).id === "fixed_string");
		if (lowCardinality) {
			if (isSmallNumber(first!)) return dictionaryTable(nullableTable(numberTable(total)));
			if (text) return dictionaryTable(nullableTable(stringTable("bytes")));
		} else {
			if (isSmallNumber(first!)) return nullable ? nullableTable(numberTable(total)) : numberTable(total, better && total === 8);
			if (text) return nullable ? nullableTable(stringTable("string")) : stringTable(better ? "better" : "string");
		}
	}
	if (widths && nullable && !lowCardinality) {
		const order = widths.map((_, i) => i);
		if (total + 2 <= 16) return packedTable(4, { nullBytes: 2, order });
		if (total + 4 <= 32) return packedTable(8, { nullBytes: 4, order });
	} else if (widths && !nullable) {
		const order = lowCardinality ? widths.map((_, i) => i) : packedOrder(widths, total);
		if (lowCardinality && total <= 16) return packedTable(4, { nullBytes: 0, order });
		if (total <= 2) return smallPackedTable({ nullBytes: 0, order });
		if (total <= 8) return packedTable(2, { nullBytes: 0, order });
		if (total <= 16) return packedTable(4, { nullBytes: 0, order }, better);
		if (total <= 32) return packedTable(8, { nullBytes: 0, order }, better);
	}
	return serializedTable(keys, better);
}

/** The table for keys of `GROUP BY` over streams, where Proton has no method for a single nullable key and packs or serializes it. */
export function streamingTable(keys: readonly DataType[]): KeyTable {
	const [type] = keys;
	if (keys.length > 1 || type!.id !== "nullable") return aggregationTable(keys);
	const width = fixedWidth(removeNullable(type!).createColumn());
	if (width > 0 && width <= 14) return packedTable(4, { nullBytes: 2, order: [0] });
	if (width > 0 && width <= 28) return packedTable(8, { nullBytes: 4, order: [0] });
	return serializedTable(keys);
}

/** The table for `DISTINCT` and the like, where only the rows of new keys matter and not their order in the table. */
export function distinctTable(columns: readonly Column[], types?: readonly DataType[]): KeyTable {
	const [first] = columns;
	if (columns.length === 1) {
		if (first instanceof ColumnLowCardinality) return dictionaryTable(distinctTable([first.dictionary]));
		if (first instanceof ColumnVector) return numberTable(fixedWidth(first), false, true);
		if (first instanceof ColumnNullable && first.nested instanceof ColumnVector)
			return nullableTable(numberTable(fixedWidth(first.nested), false, true));
		if (first instanceof ColumnString) return new QuickStringTable(([column]) => column as ColumnString);
	}
	const plain = columns.map((column) => (column instanceof ColumnLowCardinality ? column.dictionary : column));
	const nullable = plain.some((column) => column instanceof ColumnNullable);
	const widths = widthsOf(plain.map((column) => (column instanceof ColumnNullable ? column.nested : column)));
	if (widths) {
		const nullBytes = nullable ? Math.ceil(columns.length / 8) : 0;
		const total = sum(widths) + nullBytes;
		const order = widths.map((_, i) => i);
		if (total <= 32) return packedTable(total <= 8 ? 2 : total <= 16 ? 4 : 8, { nullBytes, order });
	}
	return new QuickStringTable((columns, rows) => serializeKeys(columns, rows, types));
}

/** The bytes of the table in which Proton keeps the different keys of a set or for `DISTINCT`, by their number. Limits count these. */
export function setBytes(columns: readonly Column[], types: readonly DataType[]): (keys: number) => number {
	const plain = columns.map((column) => (column instanceof ColumnNullable ? column.nested : column));
	const [first] = plain;
	const widths = widthsOf(plain);
	const total = widths ? sum(widths) : Number.POSITIVE_INFINITY;
	const cellsOf = (width: number) => (keys: number) => width * cellsFor(keys);
	if (columns.some((column) => column instanceof ColumnNullable)) return cellsOf(total > 14 && total <= 28 ? 32 : 16);
	if (columns.length === 1) {
		if (isJoinNumber(types[0]!.id) && first instanceof ColumnVector) return total <= 2 ? () => 1 << (8 * total) : cellsOf(total);
		if (first!.kind === "string" || (first!.kind === "fixed_string" && total > 32)) return cellsOf(24);
	}
	return cellsOf(total > 16 && total <= 32 ? 32 : 16);
}

/** How the keys of a join are looked up. */
export type JoinMethod = "key8" | "key16" | "key32" | "key64" | "keys128" | "keys256" | "string" | "hashed";

/** Types whose values Proton takes for numbers when it chooses a method for a join: not decimals, and nothing made of them. */
export function isJoinNumber(id: string): boolean {
	return /^(u?int|interval|float|date|bool|enum)/.test(id) && id !== "datetime64";
}

/** Chooses by the keys of the right side, which are neither nullable nor constant and have no dictionaries. */
export function joinMethod(columns: readonly Column[], types: readonly DataType[]): JoinMethod {
	const [first] = columns;
	const widths = widthsOf(columns);
	if (columns.length === 1 && isJoinNumber(types[0]!.id)) {
		if (first instanceof ColumnVector) return (["key8", "key16", "key32", "key64"] as const)[Math.log2(widths![0]!)]!;
		if (first instanceof ColumnWide) return first.words === 2 ? "keys128" : "keys256";
	}
	if (widths && sum(widths) <= 16) return "keys128";
	if (widths && sum(widths) <= 32) return "keys256";
	if (columns.length === 1 && (first!.kind === "string" || first!.kind === "fixed_string")) return "string";
	return "hashed";
}

/** The table for the right side of a join. */
export function joinTable(method: JoinMethod, columns: readonly Column[], types?: readonly DataType[]): KeyTable {
	if (method === "string") return stringTable("bytes");
	if (method === "hashed") return hashedTable(types);
	if (method === "keys128" || method === "keys256") {
		const widths = columns.map(fixedWidth);
		return packedTable(method === "keys128" ? 4 : 8, { nullBytes: 0, order: packedOrder(widths, method === "keys128" ? 0 : 17) });
	}
	return numberTable({ key8: 1, key16: 2, key32: 4, key64: 8 }[method], false, true);
}
