import { type Column, ColumnConst, concatColumns } from "../../columns/index.ts";
import type { Header } from "../../common/block.ts";
import { makeNullableSafe } from "../../types/index.ts";
import { Chunk } from "../chunk.ts";
import type { JoinDescription } from "../descriptions.ts";
import { joinedHeader, positionOf } from "./join.ts";
import { adaptColumn } from "./keys.ts";
import type { StoredRows } from "./right-rows.ts";

/** Left and right rows that belong together. */
export interface Pairs {
	/** Nothing if each row of the left side comes once. */
	readonly left: Uint32Array | undefined;
	readonly right: Uint32Array;
	readonly count: number;
}

/** Puts rows of both sides together in the columns of {@link joinedHeader}. */
export class Joiner {
	readonly right: StoredRows;
	readonly join: JoinDescription;
	readonly left: Header;
	readonly header: Header;
	/** For each column of the result that comes from the right side, its position there; for keys that come from the left side, the key. */
	readonly #added: readonly { readonly right: number; readonly left: number }[];
	/** Positions of right keys by the names of the left keys that take their values where there is no left row. */
	readonly #leftKeys: ReadonlyMap<string, number>;

	/** With `ownKeys`, keys of the right side that the result needs come from there also if they equal those of the left side. */
	constructor(right: StoredRows, join: JoinDescription, left: Header, ownKeys = false) {
		this.right = right;
		this.join = join;
		this.left = left;
		this.header = joinedHeader(left, join);
		this.#leftKeys = new Map(join.leftKeysFromRight?.map(({ leftName, name }) => [leftName, positionOf(right.header, name)]));
		const sources = new Map(join.addedColumns.map(({ name, source }) => [name, source ?? name]));
		const keys = new Map(join.rightKeysFromLeft.map(({ name, leftName }) => [name, leftName]));
		this.#added = this.header.slice(left.length).map(({ name }) => {
			const leftName = keys.get(name);
			const position = right.header.findIndex((column) => column.name === (sources.get(name) ?? name));
			// With several alternatives the keys of a pair can differ.
			const fromLeft = leftName !== undefined && ((join.clauses.length === 1 && !ownKeys) || position < 0);
			return { right: position, left: fromLeft ? positionOf(left, leftName) : -1 };
		});
	}

	/** The last row of `chunk` may be one with default values, `leftNone`, for pairs without a row of the left side. */
	combine(chunk: Chunk, { left, right, count }: Pairs, leftNone = -1): Chunk {
		const { header } = this;
		const { header: rightHeader, columns: stored, rows: none } = this.right;
		const missing = this.join.strictness !== "anti" && right.includes(none);
		const alone = leftNone >= 0 && left?.includes(leftNone);
		const columns = this.left.map((source, i) => {
			const all = chunk.columns[i]!;
			const { type } = header[i]!;
			const key = alone ? this.#leftKeys.get(source.name) : undefined;
			if (key !== undefined) {
				const rightKeys = adaptColumn(stored[key]!, rightHeader[key]!.type, type);
				const rows = left!.map((row, pair) => (row === leftNone ? all.size + right[pair]! : row));
				return concatColumns([adaptColumn(all, source.type, type).full(), rightKeys]).gather(rows);
			}
			return adaptColumn(left ? all.gather(left) : all, source.type, type);
		});
		for (const [i, { right: position, left: key }] of this.#added.entries()) {
			const { type, constant } = header[this.left.length + i]!;
			if (constant) {
				columns.push(new ColumnConst(constant, count));
				continue;
			}
			if (key < 0) {
				columns.push(adaptColumn(stored[position]!.gather(right), rightHeader[position]!.type, type));
				continue;
			}
			const source = this.left[key]!.type;
			const nullable = missing ? makeNullableSafe(source) : source;
			let column = (left ? chunk.columns[key]!.gather(left) : chunk.columns[key]!).full();
			if (missing) {
				const rows = Int32Array.from(right, (row, i) => (row === none ? -1 : i));
				column = adaptColumn(column, source, nullable).gather(rows);
			}
			columns.push(adaptColumn(column, nullable, type));
		}
		return chunk.with(columns, count);
	}

	/** Rows of the right side alone. */
	alone(rows: Uint32Array): Chunk {
		const { header } = this;
		const { header: rightHeader, columns: stored } = this.right;
		const take = (position: number, to: number): Column =>
			adaptColumn(stored[position]!.gather(rows), rightHeader[position]!.type, header[to]!.type);
		const columns = this.left.map(({ name }, i) => {
			const key = this.#leftKeys.get(name);
			return key === undefined ? header[i]!.type.fillers(rows.length) : take(key, i);
		});
		for (const [i, { right }] of this.#added.entries()) columns.push(take(right, this.left.length + i));
		return new Chunk(columns, rows.length);
	}
}
