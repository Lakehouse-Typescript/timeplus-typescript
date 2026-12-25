import { type Column, concatColumns } from "../../columns/index.ts";
import type { Header } from "../../common/block.ts";
import { type DataType, makeNullableSafe } from "../../types/index.ts";
import { type Chunk, emptyChunk } from "../chunk.ts";
import type { JoinDescription } from "../descriptions.ts";
import { findColumn, type JoinProbe, type JoinSide, joinedHeader, positionOf } from "./join.ts";
import { Joiner } from "./joiner.ts";
import { adaptColumn } from "./keys.ts";

/** What a source has for some keys. */
export interface KeyValueMatches {
	readonly columns: readonly Column[];
	/** 1 for keys that are there. */
	readonly found: Uint8Array;
	/**
	 * By row of the columns the key that it belongs to, if keys can have several rows. They are in the order of the keys. Without it there is
	 * a row for each key, whose values do not matter if the key is not there.
	 */
	readonly origins?: Uint32Array;
}

/** A dictionary or anything else that finds rows by key. */
export interface KeyValueSource {
	/** All columns, with the keys. */
	readonly header: Header;
	/** Names of the keys, in the order in which {@link find} takes them. */
	readonly keys: readonly string[];
	/** Gives other columns for the key in each row. It may throw `NotReady` and is called again then. */
	find(keys: readonly Column[], types: readonly DataType[], names: readonly string[]): KeyValueMatches;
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
		const keys = this.#keys.map((position) => chunk.columns[position]!.full());
		const types = this.#keys.map((position) => this.#left[position]!.type);
		if (rows === 0) return [emptyChunk(joinedHeader(this.#left, this.#join), chunk.context)];
		const { columns, found, origins } = this.#source.find(keys, types, this.#names);
		const isAnti = strictness === "anti";
		// Rows of ANTI have the key of the left side in the columns of the right one.
		const matches = isAnti ? rowsWith(found, 0) : (origins ?? rowsWith(found, 1));
		const count = matches.length;
		const stored = this.#header.map(({ type }, i): Column => {
			const value = columns[i - keys.length];
			if (!value) return concatColumns([adaptColumn(keys[i]!, types[i]!, type).gather(matches).full(), type.defaults(1).full()]);
			if (isAnti) return type.defaults(count + 1).full();
			const column = adaptColumn(value.full(), this.#types[i]!, type);
			return concatColumns([origins ? column : column.gather(matches), type.defaults(1).full()]);
		});
		const joiner = new Joiner({ header: this.#header, rows: count, columns: stored }, this.#join, this.#left);
		if (kind === "left" && strictness !== "semi" && !isAnti) return [joiner.combine(chunk, pairsOfAll(matches, found))];
		return [joiner.combine(chunk, { left: matches, right: Uint32Array.from(matches.keys()), count })];
	}

	unmatched(): readonly Chunk[] {
		return [];
	}
}

/** Numbers of the rows whose mask has a value. */
function rowsWith(mask: Uint8Array, value: number): Uint32Array {
	const rows = new Uint32Array(mask.length);
	let count = 0;
	for (let row = 0; row < mask.length; row++) if (mask[row] === value) rows[count++] = row;
	return rows.subarray(0, count);
}

/** Each match with its row on the left side, and the rows without one with the row behind the last match. */
function pairsOfAll(matches: Uint32Array, found: Uint8Array): { left: Uint32Array | undefined; right: Uint32Array; count: number } {
	const none = matches.length;
	const most = none + found.length;
	const left = new Uint32Array(most);
	const right = new Uint32Array(most);
	let count = 0;
	let match = 0;
	for (let row = 0; row < found.length; row++) {
		const start = count;
		for (; match < none && matches[match] === row; match++) {
			left[count] = row;
			right[count++] = match;
		}
		if (count > start) continue;
		left[count] = row;
		right[count++] = none;
	}
	return { left: count === found.length ? undefined : left.subarray(0, count), right: right.subarray(0, count), count };
}
