import { type Column, ColumnConst, ColumnLowCardinality, ColumnNullable, ColumnVector } from "../../columns/index.ts";
import type { DataType } from "../../types/index.ts";

/** Rows of keys that are ready to be looked up. */
export interface JoinKeys {
	/** Neither constant nor nullable, and without dictionaries. */
	readonly columns: readonly Column[];
	/** 1 for rows with a null in some key. */
	readonly nulls: Uint8Array | undefined;
}

function mergeMasks(first: Uint8Array | undefined, second: Uint8Array): Uint8Array {
	return first ? first.map((value, row) => value | second[row]!) : second;
}

export function joinKeys(keys: readonly Column[]): JoinKeys {
	let nulls: Uint8Array | undefined;
	const columns = keys.map((key) => {
		const full = key.full();
		const plain = full instanceof ColumnLowCardinality ? full.decode() : full;
		if (!(plain instanceof ColumnNullable)) return plain;
		nulls = mergeMasks(nulls, plain.nulls);
		return plain.nested;
	});
	return { columns, nulls: nulls?.includes(1) ? nulls : undefined };
}

/** Rows for which a condition of `ON` does not hold, marked with 1. Nothing if it holds for all. */
export function failedRows(condition: Column | undefined, rows: number): Uint8Array | undefined {
	if (!condition) return undefined;
	if (condition instanceof ColumnConst) return failedRows(condition.data, 1)?.[0] ? new Uint8Array(rows).fill(1) : undefined;
	if (condition instanceof ColumnLowCardinality) return failedRows(condition.decode(), rows);
	if (condition instanceof ColumnNullable) {
		const failed = failedRows(condition.nested, rows);
		return failed ? mergeMasks(failed, condition.nulls) : condition.nulls;
	}
	if (!(condition instanceof ColumnVector)) return new Uint8Array(rows).fill(1);
	return Uint8Array.from(condition.data as Uint8Array, (value) => (value === 0 ? 1 : 0));
}

export function anyOf(first: Uint8Array | undefined, second: Uint8Array | undefined): Uint8Array | undefined {
	return first && second ? mergeMasks(first, second) : (first ?? second);
}

/** Brings a column of one type to another that is the same up to `nullable` and `low_cardinality`. Null becomes the default value. */
export function adaptColumn(column: Column, from: DataType, to: DataType): Column {
	if (from.equals(to)) return column;
	const constant = column instanceof ColumnConst;
	let result = constant ? column.data : column;
	const wantsDictionary = to.id === "low_cardinality";
	const nullable = wantsDictionary ? to.createColumn() : undefined;
	const wantsNull = to.id === "nullable" || (nullable instanceof ColumnLowCardinality && nullable.dictionary instanceof ColumnNullable);
	if (result instanceof ColumnLowCardinality) {
		if (wantsDictionary && result.dictionary instanceof ColumnNullable === wantsNull) return column;
		result = result.decode();
	}
	if (wantsNull && !(result instanceof ColumnNullable)) result = new ColumnNullable(result, new Uint8Array(result.size));
	if (!wantsNull && result instanceof ColumnNullable) result = withoutNulls(result);
	if (wantsDictionary) result = ColumnLowCardinality.encode(result);
	return constant ? new ColumnConst(result, column.size) : result;
}

function withoutNulls({ nested, nulls }: ColumnNullable): Column {
	if (!nulls.includes(1)) return nested;
	return nested.gather(Int32Array.from(nulls, (isNull, row) => (isNull ? -1 : row)));
}
