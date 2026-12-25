import { type Column, concatColumns } from "../../columns/index.ts";
import type { Header } from "../../common/block.ts";
import { type DataType, makeNullableSafe } from "../../types/index.ts";
import { type Chunk, emptyChunk } from "../chunk.ts";
import type { JoinDescription } from "../descriptions.ts";
import { findColumn, type JoinProbe, type JoinSide, joinedHeader, positionOf } from "./join.ts";
import { Joiner } from "./joiner.ts";
import { adaptColumn } from "./keys.ts";

/** A dictionary or anything else that finds at most one row for each key. */
export interface KeyValueSource {
	/** All columns, with the keys. */
	readonly header: Header;
	/** Names of the keys, in the order in which {@link find} takes them. */
	readonly keys: readonly string[];
	/**
	 * Gives other columns for the key in each row. `found` is 1 where the key is there; elsewhere the values do not matter. It may throw
	 * `NotReady` and is called again then.
	 */
	find(
		keys: readonly Column[],
		types: readonly DataType[],
		names: readonly string[],
	): { readonly columns: readonly Column[]; readonly found: Uint8Array };
}

/** Whether a join can ask for each key by itself. All keys must be used, and nothing else. `rightKeys` have the names of the source. */
export function canAskForKeys({ kind, strictness, clauses }: JoinDescription, keys: readonly string[]): boolean {
	const isKnown = kind === "inner" ? strictness === "all" : kind === "left" && /^(any|all|semi|anti)$/.test(strictness);
	const [clause] = clauses;
	if (!isKnown || clauses.length !== 1 || clause!.leftCondition || clause!.rightCondition) return false;
	return clause!.rightKeys.length === keys.length && keys.every((key) => clause!.rightKeys.includes(key));
}

/** `join_algorithm = 'direct'`: the right side is not read but asked for the keys of each chunk. */
export class KeyValueSide implements JoinSide {
	readonly source: KeyValueSource;

	constructor(source: KeyValueSource) {
		this.source = source;
	}

	get totalsHeader(): Header {
		return this.source.header;
	}

	probe(join: JoinDescription, left: Header): JoinProbe {
		return new KeyValueProbe(this.source, join, left);
	}
}

class KeyValueProbe implements JoinProbe {
	readonly #source: KeyValueSource;
	readonly #join: JoinDescription;
	readonly #left: Header;
	/** Position of each key of the source on the left side. */
	readonly #keys: readonly number[];
	/** Columns of the source that the result needs besides the keys. */
	readonly #names: readonly string[];
	readonly #types: readonly DataType[];
	/** What is put next to the left side: the keys, then the other columns. */
	readonly #header: Header;

	constructor(source: KeyValueSource, join: JoinDescription, left: Header) {
		this.#source = source;
		this.#join = join;
		this.#left = left;
		const { leftKeys, rightKeys } = join.clauses[0]!;
		this.#keys = source.keys.map((key) => positionOf(left, leftKeys[rightKeys.indexOf(key)]!));
		const needed = new Set(join.addedColumns.map(({ name, source: own }) => own ?? name));
		this.#names = [...needed].filter((name) => !source.keys.includes(name));
		this.#types = [...source.keys, ...this.#names].map((name) => findColumn(source.header, name).type);
		const orNull = join.useNulls && join.kind === "left";
		this.#header = [...source.keys, ...this.#names].map((name, i) => {
			const type = this.#types[i]!;
			return { name, type: orNull ? makeNullableSafe(type) : type };
		});
	}

	join(chunk: Chunk): readonly Chunk[] {
		const { kind, strictness } = this.#join;
		const { rows } = chunk;
		const isAnti = strictness === "anti";
		const none = rows;
		const keys = this.#keys.map((position) => chunk.columns[position]!.full());
		const types = this.#keys.map((position) => this.#left[position]!.type);
		if (rows === 0) return [emptyChunk(joinedHeader(this.#left, this.#join), chunk.context)];
		const { columns, found } = this.#source.find(keys, types, this.#names);
		const places = Int32Array.from(found, (isFound, row) => (isFound ? row : -1));
		const stored = this.#header.map(({ type }, i): Column => {
			const value = columns[i - keys.length];
			const column = value ? adaptColumn(value.full(), this.#types[i]!, type).gather(places) : adaptColumn(keys[i]!, types[i]!, type);
			return concatColumns([column.full(), type.defaults(1).full()]);
		});
		const joiner = new Joiner({ header: this.#header, rows, columns: stored }, this.#join, this.#left);
		if (kind === "left" && strictness !== "semi" && !isAnti) {
			const right = Uint32Array.from(places, (place) => (place < 0 ? none : place));
			return [joiner.combine(chunk, { left: undefined, right, count: rows })];
		}
		// Rows of ANTI have the key of the left side in the columns of the right one.
		const picked = new Uint32Array(rows);
		let count = 0;
		for (let row = 0; row < rows; row++) if ((found[row] === 0) === isAnti) picked[count++] = row;
		const pairs = picked.subarray(0, count);
		return [joiner.combine(chunk, { left: pairs, right: pairs, count })];
	}

	unmatched(): readonly Chunk[] {
		return [];
	}
}
