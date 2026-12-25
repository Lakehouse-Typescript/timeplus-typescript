import type { ByteString } from "../common/bstr.ts";

/**
 * One value of a column. By type:
 * - integers up to 32 bits, floats, bool, date, date32, datetime, ipv4, enums, decimal32: `number`
 * - 64 bits and wider, datetime64, time64, decimal64 and wider, interval, uuid: `bigint` (decimals and datetime64 without their scale)
 * - uuid has the first half of its text in the lower 64 bits, so that the second half counts more in comparisons
 * - string, fixed_string, ipv6 (16 bytes): byte string
 * - array: `Value[]`, tuple: `Value[]`, map: `[key, value][]`
 * - nullable: `null` or the value; low_cardinality: the value
 * - variant and dynamic: {@link VariantValue} or `null`; json: {@link JsonObjectValue}
 * - aggregate_function: the state
 */
export type Value = null | number | bigint | ByteString | boolean | Value[] | VariantValue | JsonObjectValue | AggregateStateValue;

export class VariantValue {
	/** Name of the type of the value. */
	readonly type: string;
	readonly value: Value;
	constructor(type: string, value: Value) {
		this.type = type;
		this.value = value;
	}
}

/** The paths of one json value, sorted by path. Values of paths without a declared type are {@link VariantValue}s. */
export class JsonObjectValue {
	readonly paths: Map<ByteString, Value>;
	constructor(paths: Map<ByteString, Value>) {
		this.paths = paths;
	}
}

/** State of an aggregate function, held by an `aggregate_function` column. */
export interface AggregateStateValue {
	readonly aggregateState: true;
	/** Written by the function that owns the state. */
	readonly state: unknown;
}

export type ColumnKind =
	| "u8"
	| "u16"
	| "u32"
	| "u64"
	| "u128"
	| "u256"
	| "i8"
	| "i16"
	| "i32"
	| "i64"
	| "i128"
	| "i256"
	| "f32"
	| "f64"
	| "string"
	| "fixed_string"
	| "array"
	| "tuple"
	| "map"
	| "nullable"
	| "low_cardinality"
	| "variant"
	| "dynamic"
	| "object"
	| "aggregate_state"
	| "nothing"
	| "const"
	| "late"
	| "function"
	| "set";

/** Row numbers to take. A negative number stands for the default value. */
export type RowIndexes = Int32Array | Uint32Array;

/**
 * Values of one type, stored by column. Columns never change once they are made; {@link ColumnBuilder}s make new ones.
 * Slices share the memory of the column they come from.
 */
export abstract class Column {
	abstract readonly kind: ColumnKind;
	/** Number of rows. */
	abstract readonly size: number;

	abstract get(row: number): Value;
	/** Rows `[start, end)`, sharing memory. */
	abstract slice(start: number, end: number): Column;
	/** Rows whose mask byte is not zero; `count` is how many those are. */
	abstract filter(mask: Uint8Array, count: number): Column;
	/** Rows by number; negative numbers give the default value. */
	abstract gather(rows: RowIndexes): Column;
	/** Compares row `row` with row `otherRow` of a column of the same structure. `nullsLast` is 1 if null and nan are greater than everything, -1 if less. */
	abstract compare(row: number, other: Column, otherRow: number, nullsLast: number): number;
	abstract builder(capacity?: number): ColumnBuilder;
	abstract isDefaultAt(row: number): boolean;
	/** Bytes of memory that the rows take, approximately. */
	abstract byteSize(): number;

	/** Repeats each row; row `i` appears `offsets[i + 1] - offsets[i]` times. */
	replicate(offsets: Uint32Array): Column {
		const base = offsets[0]!;
		const rows = new Uint32Array(offsets[offsets.length - 1]! - base);
		for (let i = 0; i + 1 < offsets.length; i++) rows.fill(i, offsets[i]! - base, offsets[i + 1]! - base);
		return this.gather(rows);
	}

	/** The column without the wrapping of a constant. */
	full(): Column {
		return this;
	}

	get isConst(): boolean {
		return false;
	}

	get isNullable(): boolean {
		return false;
	}

	/** True if the row is null. */
	isNullAt(_row: number): boolean {
		return false;
	}

	/** An empty column of the same structure. */
	cloneEmpty(): Column {
		return this.slice(0, 0);
	}

	/** The rows as an array of values. */
	toArray(): Value[] {
		const values: Value[] = new Array(this.size);
		for (let i = 0; i < values.length; i++) values[i] = this.get(i);
		return values;
	}
}

/** Collects rows for a new column. */
export interface ColumnBuilder {
	readonly size: number;
	append(value: Value): void;
	appendDefault(): void;
	/** Appends one row of a column of the same structure. */
	appendFrom(source: Column, row: number): void;
	/** Appends rows `[start, end)` of a column of the same structure. */
	appendRange(source: Column, start: number, end: number): void;
	/** Makes room for the rows of some columns, which will be appended next. */
	expect?(columns: readonly Column[]): void;
	/** Takes the last `count` rows away. */
	pop(count: number): void;
	/** Gives the column and leaves the builder empty. */
	finish(): Column;
}

/** Appends one row `count` times. */
export function appendMany(builder: ColumnBuilder, source: Column, row: number, count: number): void {
	for (let i = 0; i < count; i++) builder.appendFrom(source, row);
}

/** Joins columns of one structure into one. */
export function concatColumns(columns: readonly Column[]): Column {
	if (columns.length === 1) return columns[0]!;
	const filled = columns.filter((column) => column.size > 0);
	if (filled.length === 0) return columns[0]!.full().cloneEmpty();
	if (filled.length === 1) return filled[0]!;
	let total = 0;
	for (const column of filled) total += column.size;
	const full = filled.map((column) => column.full());
	const builder = full[0]!.builder(total);
	builder.expect?.(full);
	for (const column of full) builder.appendRange(column, 0, column.size);
	return builder.finish();
}
