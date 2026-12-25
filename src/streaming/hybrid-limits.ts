import type { AggregateFunction } from "../aggregates/aggregate-function.ts";
import { type Column, ColumnNullable } from "../columns/index.ts";
import { DbError } from "../common/errors.ts";
import { fixedWidth } from "../processors/hash-table/packing.ts";
import {
	type ArrayType,
	type DataType,
	type FixedStringType,
	type MapType,
	NullableType,
	removeLowCardinality,
	removeNullable,
	type TupleType,
	type VariantType,
} from "../types/index.ts";
import type { GroupLayout } from "./groups.ts";

/** Functions whose states have parts in memory that the hybrid hash table of Proton cannot write to disk. */
const usesArena = /^(group_array_sorted|group_concat|(avg|median)_time_weighted)/;

/** The hybrid hash table of Proton, which can move groups to disk, does not know all functions. */
export function checkHybridFunctions(functions: readonly AggregateFunction[]): void {
	for (const { name } of functions) {
		if (!usesArena.test(name)) continue;
		const shown = name.replace(/^group_concat/, "groupConcat");
		throw new DbError("NOT_IMPLEMENTED", `${shown} is not supported yet in HybridAggregator since it allocates memory in arena`);
	}
}

const widthOf = (type: DataType): number => fixedWidth(type.createColumn());

/** How Proton names the column of a type. */
function columnName(type: DataType): string {
	const list = (types: readonly DataType[]): string => types.map(columnName).join(", ");
	switch (type.id) {
		case "nullable":
			return `nullable(${columnName((type as NullableType).nested)})`;
		case "array":
			return `array(${columnName((type as ArrayType).nested)})`;
		case "tuple":
			return `tuple(${list((type as TupleType).elements)})`;
		case "map":
			return `map(${list([(type as MapType).key, (type as MapType).value])})`;
		case "variant":
			return `variant(${list((type as VariantType).variants)})`;
		case "fixed_string":
			return `fixed_string(${(type as FixedStringType).width})`;
		case "low_cardinality":
			return "ColumnLowCardinality";
		default: {
			const { kind } = type.createColumn();
			return /^[iuf]\d+$/.test(kind) ? kind.replace(/^i/, "int").replace(/^u/, "uint").replace(/^f/, "float") : type.name;
		}
	}
}

/** The first type inside of a key whose size the hybrid hash table cannot tell. */
function unknownSize(type: DataType): DataType | undefined {
	const plain = removeLowCardinality(type);
	if (plain !== type) return unknownSize(removeNullable(plain));
	if (type.id === "array") return unknownSize((type as ArrayType).nested);
	return type.id === "string" || widthOf(type) > 0 ? undefined : type;
}

/**
 * Whether the hybrid table packs the keys with a window into a few bytes as soon as one of them can be null, even if others, such as
 * strings, have no fixed size.
 */
function packsAll({ windowTypes, keyTypes }: GroupLayout): boolean {
	const types = [...windowTypes, ...keyTypes];
	if (windowTypes.length === 0 || !types.some((type) => type.id === "nullable") || types.some((type) => type.id === "low_cardinality"))
		return false;
	const total = types.reduce((sum, type) => sum + widthOf(removeNullable(type)), 0);
	return total + 4 <= 32;
}

/** Keys as the hybrid table knows them: those without a fixed size are lost when it packs all of them, and only nulls stay what they are. */
export function hybridKeys(layout: GroupLayout, keys: readonly Column[]): readonly Column[] {
	if (!packsAll(layout)) return keys;
	return keys.map((column, i) => {
		const type = removeNullable(layout.keyTypes[i]!);
		if (widthOf(type) > 0) return column;
		const defaults = type.createColumn().gather(new Int32Array(column.size).fill(-1));
		return column instanceof ColumnNullable ? new ColumnNullable(defaults, column.nulls) : defaults;
	});
}

/** Keys that do not fit into a few bytes together are written one after the other, which works only for some types. */
export function checkHybridKeys(layout: GroupLayout): void {
	if (packsAll(layout)) return;
	const types = [...layout.windowTypes, ...layout.keyTypes].map((key) => (key instanceof NullableType ? key.nested : key));
	const isOneString = types.length === 1 && ["string", "fixed_string"].includes(removeNullable(removeLowCardinality(types[0]!)).id);
	const widths = types.map((type) => widthOf(removeNullable(removeLowCardinality(type))));
	if (isOneString || (widths.every((width) => width > 0) && widths.reduce((sum, width) => sum + width, 0) <= 32)) return;
	for (const type of types) {
		const unknown = unknownSize(type);
		if (unknown) throw new DbError("NOT_IMPLEMENTED", `Method collectSerializedValueSizes is not supported for ${columnName(unknown)}`);
	}
}
