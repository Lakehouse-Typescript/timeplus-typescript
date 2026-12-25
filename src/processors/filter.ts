import type { Column, ColumnConst, ColumnLowCardinality, ColumnNullable, ColumnVector } from "../columns/index.ts";
import { isSet } from "../columns/loops.ts";
import { DbError } from "../common/errors.ts";

/** Which rows to keep. {@link mask} has a byte for each row, not 0 for those that stay. */
export interface RowFilter {
	readonly mask: Uint8Array;
	readonly count: number;
}

function structure(column: Column): string {
	switch (column.kind) {
		case "nullable":
			return `nullable(${structure((column as ColumnNullable).nested)})`;
		case "low_cardinality":
			return structure((column as ColumnLowCardinality).dictionary);
		case "string":
			return "string";
		default:
			return column.kind
				.replace(/^u(?=\d)/, "uint")
				.replace(/^i(?=\d)/, "int")
				.replace(/^f(?=\d)/, "float");
	}
}

/** The value of a condition that is the same for all rows, or nothing if it is not known to be. */
export function constantCondition(column: Column): boolean | undefined {
	if (column.kind === "nothing" || (column.kind === "nullable" && (column as ColumnNullable).nested.kind === "nothing")) return false;
	if (column.kind !== "const") return undefined;
	const { data, value } = column as ColumnConst;
	let inner = data;
	if (inner.kind === "low_cardinality") inner = (inner as ColumnLowCardinality).dictionary;
	if (inner.kind === "nullable") inner = (inner as ColumnNullable).nested;
	if (inner.kind === "nothing") return false;
	if (inner.kind !== "u8") {
		const text = `Illegal type ${structure(data)} of column for constant filter. Must be bool or nullable(bool).`;
		throw new DbError("ILLEGAL_TYPE_OF_COLUMN_FOR_FILTER", text);
	}
	return Boolean(value);
}

export function countMask(mask: Uint8Array): number {
	let count = 0;
	for (let i = 0; i < mask.length; i++) count += isSet(mask[i]!);
	return count;
}

/** Reads a condition. Null counts as false. */
export function rowFilter(column: Column): RowFilter {
	let plain = column.full();
	if (plain.kind === "low_cardinality") plain = (plain as ColumnLowCardinality).decode();
	if (plain.kind === "u8") {
		const mask = (plain as ColumnVector).data as Uint8Array;
		return { mask, count: countMask(mask) };
	}
	if (plain.kind === "nullable") {
		const { nested, nulls } = plain as ColumnNullable;
		if (nested.kind === "nothing") return { mask: new Uint8Array(nulls.length), count: 0 };
		if (nested.kind === "u8") {
			const values = (nested as ColumnVector).data as Uint8Array;
			const mask = new Uint8Array(values.length);
			let count = 0;
			for (let i = 0; i < mask.length; i++) {
				if (values[i] === 0 || nulls[i] !== 0) continue;
				mask[i] = 1;
				count++;
			}
			return { mask, count };
		}
	}
	throw new DbError(
		"ILLEGAL_TYPE_OF_COLUMN_FOR_FILTER",
		`Illegal type ${structure(plain)} of column for filter. Must be bool, uint8, nullable(bool), nullable(uint8) or const variants of them.`,
	);
}
