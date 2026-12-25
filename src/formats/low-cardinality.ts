import { type Column, ColumnArray, ColumnLowCardinality, ColumnMap, ColumnTuple } from "../columns/index.ts";
import { DbError } from "../common/errors.ts";
import { ArrayType, type DataType, LowCardinalityType, MapType, TupleType } from "../types/index.ts";

/** The type with every `low_cardinality(T)` in arrays, tuples and maps replaced by T. */
export function withoutLowCardinality(type: DataType): DataType {
	if (type instanceof LowCardinalityType) return type.nested;
	if (type instanceof ArrayType) return new ArrayType(withoutLowCardinality(type.nested));
	if (type instanceof MapType) return new MapType(withoutLowCardinality(type.key), withoutLowCardinality(type.value));
	if (type instanceof TupleType) {
		const elements = type.elements.map(withoutLowCardinality);
		return type.hasNames ? new TupleType(elements, type.names) : new TupleType(elements);
	}
	return type;
}

/** The same for a column. */
export function decodeLowCardinality(column: Column): Column {
	if (column instanceof ColumnLowCardinality) return column.decode();
	if (column instanceof ColumnArray) return new ColumnArray(column.offsets, decodeLowCardinality(column.data));
	if (column instanceof ColumnMap) return new ColumnMap(decodeLowCardinality(column.nested) as ColumnArray);
	if (column instanceof ColumnTuple) return new ColumnTuple(column.elements.map(decodeLowCardinality), column.size);
	return column;
}

/** Adds or removes `low_cardinality`, where that is all that two types differ in. */
export function convertLowCardinality(column: Column, from: DataType, to: DataType): Column {
	if (from.equals(to) || (from.id === to.id && from.id.startsWith("enum"))) return column;
	if (from instanceof LowCardinalityType && to.equals(from.nested)) return (column as ColumnLowCardinality).decode();
	if (to instanceof LowCardinalityType && from.equals(to.nested)) return ColumnLowCardinality.encode(column);
	if (from instanceof ArrayType && to instanceof ArrayType) {
		const { offsets, data } = column as ColumnArray;
		return new ColumnArray(offsets, convertLowCardinality(data, from.nested, to.nested));
	}
	if (from instanceof TupleType && to instanceof TupleType && from.elements.length === to.elements.length) {
		const { elements, size } = column as ColumnTuple;
		return new ColumnTuple(
			elements.map((element, i) => convertLowCardinality(element, from.elements[i]!, to.elements[i]!)),
			size,
		);
	}
	throw new DbError("TYPE_MISMATCH", `Cannot convert: ${from.name} to ${to.name}`);
}
