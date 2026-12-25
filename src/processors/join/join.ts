import { DbError } from "../../common/errors.ts";
import { type DataType, makeNullableSafe } from "../../types/index.ts";
import type { Header, NameAndType } from "../../common/block.ts";
import type { Chunk } from "../chunk.ts";
import type { JoinDescription } from "../descriptions.ts";

/** The right side of a join when all of its rows are there: a hash table, or anything that finds rows by key. */
export interface JoinSide {
	/**
	 * Joins a chunk of the left side. One chunk can give very many rows, so the result comes in parts.
	 * Columns are those of {@link joinedHeader}.
	 */
	join(chunk: Chunk, join: JoinDescription, left: Header): Iterable<Chunk>;
	/** Rows of the right side that no row of the left side has matched, for `RIGHT` and `FULL`. Called after all calls of {@link join}. */
	unmatched?(join: JoinDescription, left: Header): Iterable<Chunk>;
	/** The row of `WITH TOTALS` of the right side. */
	readonly totals?: Chunk | undefined;
}

/** What a join gives: the columns of the left side, then those that the right side adds, then keys of the right side with values of the left. */
export function joinedHeader(left: Header, join: JoinDescription): Header {
	const { kind, useNulls } = join;
	const fillsLeft = kind === "right" || kind === "full";
	const fillsRight = kind === "left" || kind === "full";
	const header = left.map((column): NameAndType => {
		if (!fillsLeft) return column;
		return { name: column.name, type: useNulls ? makeNullableSafe(column.type) : column.type };
	});
	const names = new Set(header.map(({ name }) => name));
	const add = (name: string, type: DataType): void => {
		if (names.has(name)) return;
		names.add(name);
		header.push({ name, type });
	};
	for (const { name, type } of join.addedColumns) add(name, type);
	for (const { name, leftName, type } of join.rightKeysFromLeft) {
		const source = left.find((column) => column.name === leftName);
		if (!source) throw new DbError("NOT_FOUND_COLUMN_IN_BLOCK", `Not found column ${leftName} in block`);
		add(name, type ?? (useNulls && fillsRight ? makeNullableSafe(source.type) : source.type));
	}
	return header;
}
