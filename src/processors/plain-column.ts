import { type Column, ColumnArray, ColumnLowCardinality, ColumnMap, ColumnNullable, ColumnTuple } from "../columns/index.ts";

/** A column without constants and dictionaries, also inside of arrays and the like. */
export function plainColumn(column: Column): Column {
	const full = column.full();
	if (full instanceof ColumnLowCardinality) return full.decode();
	if (full instanceof ColumnArray) {
		const data = plainColumn(full.data);
		return data === full.data ? full : new ColumnArray(full.offsets, data);
	}
	if (full instanceof ColumnTuple) {
		const elements = full.elements.map(plainColumn);
		return elements.every((element, i) => element === full.elements[i]) ? full : new ColumnTuple(elements, full.size);
	}
	if (full instanceof ColumnMap) {
		const nested = plainColumn(full.nested) as ColumnArray;
		return nested === full.nested ? full : new ColumnMap(nested);
	}
	if (full instanceof ColumnNullable) {
		const nested = plainColumn(full.nested);
		return nested === full.nested ? full : new ColumnNullable(nested, full.nulls);
	}
	return full;
}
