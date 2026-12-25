import { type Column, ColumnLowCardinality, ColumnVector, ColumnWide } from "../../columns/index.ts";
import type { Header, NameAndType } from "../../common/block.ts";
import { DbError } from "../../common/errors.ts";
import { type DataType, isNullable, makeNullableSafe, removeLowCardinality, removeNullable } from "../../types/index.ts";
import type { Chunk } from "../chunk.ts";
import type { JoinDescription } from "../descriptions.ts";

/** The right side of a join when all of its rows are there: a hash table, or anything that finds rows by key. */
export interface JoinSide {
	/** Starts a join. The side can serve several queries at the same time. */
	probe(join: JoinDescription, left: Header): JoinProbe;
	/** The row of `WITH TOTALS` of the right side, with the columns of {@link totalsHeader}. */
	readonly totals?: Chunk | undefined;
	readonly totalsHeader?: Header;
	/** The side has no rows at all. */
	readonly empty?: boolean;
}

/** One join with a right side. */
export interface JoinProbe {
	/** Joins a chunk of the left side. One chunk can give very many rows, so the result comes in parts. Columns are those of {@link joinedHeader}. */
	join(chunk: Chunk): Iterable<Chunk>;
	/** Rows of the right side that no row of the left side has matched, for `RIGHT` and `FULL`. Called after all calls of {@link join}. */
	unmatched(): Iterable<Chunk>;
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
	const add = (name: string, type: DataType, constant?: Column): void => {
		if (names.has(name)) return;
		names.add(name);
		header.push(constant ? { name, type, constant } : { name, type });
	};
	for (const { name, type, constant } of join.addedColumns) add(name, type, constant);
	for (const { name, leftName, type } of join.rightKeysFromLeft) {
		const source = findColumn(left, leftName).type;
		const nullable = type ? isNullable(removeLowCardinality(type)) : useNulls && fillsRight;
		// A key of type bool stays one if the right key is of type uint8.
		const own = nullable ? makeNullableSafe(source) : removeNullable(source);
		add(name, type && !own.equals(type) ? type : own);
	}
	return header;
}

export function findColumn(header: Header, name: string): NameAndType {
	return header[positionOf(header, name)]!;
}

export function positionOf(header: Header, name: string): number {
	const position = header.findIndex((column) => column.name === name);
	if (position < 0) throw new DbError("NOT_FOUND_COLUMN_IN_BLOCK", `Not found column ${name} in block`);
	return position;
}

/** Only rows that the right side does not have, or has without a partner, can come from {@link JoinProbe.unmatched}. */
export function givesUnmatched({ kind, strictness }: JoinDescription): boolean {
	return (kind === "right" || kind === "full") && strictness !== "asof" && strictness !== "semi";
}

const withoutNull = (type: DataType): DataType => removeNullable(removeLowCardinality(type));

/** Throws if the rows of the right side cannot be put in order by their last key. */
export function checkAsofKey(right: Header, { kind, clauses }: JoinDescription): void {
	if (kind !== "left" && kind !== "inner") {
		throw new DbError("NOT_IMPLEMENTED", "Wrong ASOF JOIN type. Only ASOF and LEFT ASOF joins are supported");
	}
	if (clauses[0]!.rightKeys.length <= 1) throw new DbError("SYNTAX_ERROR", "ASOF join needs at least one equi-join column");
	const { type } = findColumn(right, clauses[0]!.rightKeys.at(-1)!);
	const sample = removeNullable(type).createColumn();
	if (!(sample instanceof ColumnVector || sample instanceof ColumnWide) || /^(uuid|ipv)/.test(removeNullable(type).id)) {
		const family = sample instanceof ColumnLowCardinality ? "ColumnLowCardinality" : removeNullable(type).id;
		throw new DbError("BAD_TYPE_OF_FIELD", `ASOF join not supported for type: ${family}`);
	}
}

/** Throws if the keys of both sides do not fit together. */
export function checkJoin(left: Header, right: Header, join: JoinDescription): void {
	const { kind, strictness, clauses } = join;
	if (kind === "cross" || kind === "comma") return;
	if (strictness === "asof") checkAsofKey(right, join);
	for (const { leftKeys, rightKeys, leftCondition, rightCondition } of clauses) {
		for (const [i, leftKey] of leftKeys.entries()) {
			const leftType = withoutNull(findColumn(left, leftKey).type);
			const rightType = withoutNull(findColumn(right, rightKeys[i]!).type);
			if (leftType.equals(rightType)) continue;
			throw new DbError(
				"TYPE_MISMATCH",
				`Type mismatch of columns to JOIN by: ${leftKey} :: ${leftType.name} at left, ${rightKeys[i]} :: ${rightType.name} at right`,
			);
		}
		for (const [header, name] of [
			[left, leftCondition],
			[right, rightCondition],
		] as const) {
			if (!name) continue;
			const type = withoutNull(findColumn(header, name).type);
			if (type.id === "uint8" || type.id === "bool") continue;
			const text = `Expected logical expression in JOIN ON section, got unexpected column '${name}' of type '${type.name}'`;
			throw new DbError("INVALID_JOIN_ON_EXPRESSION", text);
		}
	}
}
