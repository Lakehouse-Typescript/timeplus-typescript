/**
 * The bytes that Proton counts for the right side of a join. Limits such as `max_bytes_in_join` are for these, and where a join goes over
 * to files the order of its rows depends on them. So the free room of arrays and tables counts, too, as Proton takes it.
 */
import {
	type Column,
	ColumnArray,
	ColumnFixedString,
	ColumnLowCardinality,
	ColumnMap,
	ColumnNullable,
	ColumnString,
	ColumnTuple,
} from "../../columns/index.ts";
import type { ArrayType, DataType, LowCardinalityType, MapType, NullableType, TupleType } from "../../types/index.ts";
import type { JoinMethod } from "../hash-table/choose.ts";
import { fixedWidth, rawBytes } from "../hash-table/packing.ts";
import { degreeFor, FIRST_DEGREE, nextDegree } from "../hash-table/maps.ts";

/**
 * How a column was made: at once with room for its rows and no more, or row by row or piece by piece after room for `reserved` rows was
 * made.
 */
export type Making = { readonly by: "size" } | { readonly by: "rows" | "pieces"; readonly reserved: number };

/** Most functions and the reading of tables make columns like this. */
export const usualMaking: Making = { by: "pieces", reserved: 0 };

/** An array itself, without its values. */
const ARRAY = 24;
/** Bytes that an array takes at least once something is added. */
const FIRST_ROOM = 4096;

/** A dictionary itself, without its values. */
const DICTIONARY = 122;

const roundUp = (bytes: number, unit: number): number => Math.ceil(bytes / unit) * unit;

const powerOfTwo = (bytes: number): number => 2 ** Math.ceil(Math.log2(bytes));

/** Bytes that are kept free on both sides of the values. */
const padding = (width: number): number => roundUp(63, width) + roundUp(roundUp(64, width), 16);

/** Bytes for `count` values. An `exact` array takes no more than it needs when room is made before. */
function arrayBytes(count: number, width: number, making: Making, exact = false): number {
	const needed = count * width + padding(width);
	if (making.by === "size") return needed + ARRAY;
	const { by, reserved } = making;
	let bytes = padding(width);
	if (reserved > 1) bytes = exact ? reserved * width + padding(width) : powerOfTwo(reserved * width + padding(width));
	if (bytes >= needed) return bytes + ARRAY;
	if (by === "pieces") return powerOfTwo(needed) + ARRAY;
	if (reserved <= 1) bytes = Math.max(roundUp(FIRST_ROOM, width), width + padding(width));
	while (bytes < needed) bytes *= 2;
	return bytes + ARRAY;
}

/** The making of values that come in pieces: characters of strings and the like, for which room is not made before. */
const inPieces = (making: Making, reserved = 0): Making => (making.by === "size" ? making : { by: "pieces", reserved });

/** The making of what is inside of arrays. */
const inside = (making: Making): Making => (making.by === "size" ? making : inPieces(making, making.reserved));

const isDecimal = ({ id }: DataType): boolean => id.startsWith("decimal") || id === "datetime64";

/** Bytes for the characters of strings, each with a zero behind it. An empty string is added as a single value, others are pieces. */
function textBytes({ offsets, size }: ColumnString, making: Making): number {
	const startsEmpty = making.by === "rows" && size > 0 && offsets[0] === offsets[1];
	return arrayBytes(
		(size === 0 ? 0 : offsets[size]! - offsets[0]!) + size,
		1,
		startsEmpty ? { by: "rows", reserved: 0 } : inPieces(making),
	);
}

/**
 * What is not in a dictionary here but has a place in one of Proton: null and the default value. `places` tells how many of them there are,
 * and `bytes` how much their values take.
 */
function missingEntries(dictionary: Column): { readonly places: number; readonly bytes: number } {
	const [nulls, values] = dictionary instanceof ColumnNullable ? [dictionary.nulls, dictionary.nested] : [undefined, dictionary];
	const isText = values instanceof ColumnString;
	const width = isText ? 9 : fixedWidth(values);
	const raw = isText ? undefined : rawBytes(values);
	const isDefault = (row: number): boolean => {
		if (nulls?.[row]) return false;
		if (isText) return values.offsets[row] === values.offsets[row + 1];
		for (let at = row * width; at < (row + 1) * width; at++) if (raw![at] !== 0) return false;
		return true;
	};
	let places = nulls && !nulls.includes(1) ? 1 : 0;
	let row = 0;
	while (row < values.size && !isDefault(row)) row++;
	if (row === values.size) places++;
	return { places, bytes: places * width };
}

function dictionaryBytes(dictionary: Column, type: DataType): number {
	const isText = (dictionary instanceof ColumnNullable ? dictionary.nested : dictionary) instanceof ColumnString;
	const { places, bytes } = missingEntries(dictionary);
	const forNull = dictionary instanceof ColumnNullable ? ARRAY * (isText ? 3 : 2) + places : 0;
	return columnBytes(dictionary, type, { by: "size" }) + DICTIONARY + bytes + forNull;
}

/** Bytes for the numbers of so many entries of a dictionary. */
const numberWidth = (entries: number): number => (entries <= 2 ** 8 ? 1 : entries <= 2 ** 16 ? 2 : 4);

/** The bytes of the values themselves, without free room. */
export function plainBytes(column: Column): number {
	if (column instanceof ColumnLowCardinality) {
		const { dictionary, size } = column;
		const values = dictionary instanceof ColumnNullable ? dictionary.nested : dictionary;
		return size * numberWidth(dictionary.size) + values.byteSize() + missingEntries(dictionary).bytes;
	}
	if (column instanceof ColumnArray) return column.size * 8 + plainBytes(column.compact().data);
	if (column instanceof ColumnTuple) return column.elements.reduce((sum, element) => sum + plainBytes(element), 0);
	if (column instanceof ColumnMap) return plainBytes(column.nested);
	return column.byteSize();
}

function columnBytes(column: Column, type: DataType, making: Making): number {
	const { size } = column;
	if (column instanceof ColumnNullable)
		return columnBytes(column.nested, (type as NullableType).nested, making) + arrayBytes(size, 1, making);
	if (column instanceof ColumnString) return arrayBytes(size, 8, making) + textBytes(column, making);
	if (column instanceof ColumnFixedString) {
		const reserved = making.by === "size" ? 0 : making.reserved * column.width;
		return arrayBytes(size * column.width, 1, inPieces(making, reserved)) + 8;
	}
	if (column instanceof ColumnLowCardinality) {
		const { dictionary } = column;
		return arrayBytes(size, numberWidth(dictionary.size), making) + dictionaryBytes(dictionary, (type as LowCardinalityType).nested);
	}
	if (column instanceof ColumnArray) {
		const { nested } = type as ArrayType;
		return arrayBytes(size, 8, making) + columnBytes(column.data, nested, inside(making));
	}
	if (column instanceof ColumnTuple)
		return column.elements.reduce((sum, element, i) => sum + 8 + columnBytes(element, (type as TupleType).elements[i]!, making), ARRAY);
	if (column instanceof ColumnMap) return columnBytes(column.nested, (type as MapType).nested, making);
	const width = fixedWidth(column);
	if (width === 0) return column.byteSize() + padding(1);
	return isDecimal(type) ? arrayBytes(size, width, making, true) + 4 : arrayBytes(size, width, making);
}

/** Bytes of a list of columns itself, whose room doubles. */
const blockBytes = (columns: number): number => 96 + 32 * columns + (columns > 0 ? 48 * powerOfTwo(columns) : 0);

/** Rows in each batch of a list of rows with the same key, and the bytes of a batch. */
const BATCH = { rows: 7, bytes: 128 };

/** Memory out of which many small pieces are taken: a list of chunks, each larger than the one before. */
class Pool {
	static readonly page = 4096;
	static readonly padding = 63;
	/** From this size on chunks do not grow any more. */
	static readonly largest = 128 << 20;
	bytes = Pool.page;
	#chunk = Pool.page;
	#at = 0;

	take(bytes: number, unit = 1): void {
		const start = roundUp(this.#at, unit);
		if (start + bytes <= this.#chunk - Pool.padding) {
			this.#at = start + bytes;
			return;
		}
		const least = bytes + (unit > 1 ? unit : 0) + Pool.padding;
		const size = this.#chunk < Pool.largest ? Math.max(least, 2 * this.#chunk) : roundUp(least, Pool.largest);
		this.#chunk = roundUp(size, Pool.page);
		this.bytes += this.#chunk;
		this.#at = bytes;
	}
}

/** Bytes of a key in the cells of a table, with what is saved next to it. */
const keyBytes: Readonly<Record<JoinMethod, number>> = {
	key8: 8,
	key16: 8,
	key32: 8,
	key64: 8,
	keys128: 16,
	keys256: 32,
	string: 24,
	hashed: 16,
};

/** The table of one alternative of `ON`. */
class CountedTable {
	readonly #method: JoinMethod;
	readonly #cell: number;
	/** Rows of each key. */
	#rows = new Uint32Array(256);
	#keys = 0;
	#degree: number;

	/** With `lists`, all rows of a key are kept, and else one. */
	constructor(method: JoinMethod, lists: boolean, expected: number) {
		this.#method = method;
		this.#cell = keyBytes[method] + (lists ? 24 : 16);
		this.#degree = method === "key8" ? 8 : method === "key16" ? 16 : Math.max(FIRST_DEGREE, degreeFor(expected));
	}

	get bytes(): number {
		return 2 ** this.#degree * this.#cell;
	}

	/** Takes in the numbers of the keys of some rows. */
	add(groups: Uint32Array, none: number, lists: boolean, pool: Pool, textLength: ((row: number) => number) | undefined): void {
		for (let row = 0; row < groups.length; row++) {
			const group = groups[row]!;
			if (group === none) continue;
			if (group >= this.#keys) {
				this.#keys = group + 1;
				if (group >= this.#rows.length) {
					const grown = new Uint32Array(2 * group);
					grown.set(this.#rows);
					this.#rows = grown;
				}
				if (textLength) pool.take(textLength(row));
				this.#rows[group] = 1;
				continue;
			}
			if (lists && (this.#rows[group]! - 1) % BATCH.rows === 0) pool.take(BATCH.bytes, 8);
			this.#rows[group]!++;
		}
		if (this.#method === "key8" || this.#method === "key16") return;
		while (this.#keys > 2 ** (this.#degree - 1)) this.#degree = nextDegree(this.#degree, "fast");
	}
}

export interface CountedOptions {
	readonly methods: readonly JoinMethod[];
	/** All rows of a key are kept, and not just one. */
	readonly lists: boolean;
	/** How many keys room is made for. */
	readonly expected?: number;
}

export interface CountedColumn {
	readonly column: Column;
	readonly type: DataType;
	readonly making: Making;
}

/** The size of the right side of a join while it grows. */
export class CountedSize {
	readonly #tables: readonly CountedTable[];
	readonly #lists: boolean;
	readonly #pool = new Pool();
	#blocks = 0;

	constructor({ methods, lists, expected = 0 }: CountedOptions) {
		this.#tables = methods.map((method) => new CountedTable(method, lists, expected));
		this.#lists = lists;
	}

	get bytes(): number {
		return this.#tables.reduce((sum, table) => sum + table.bytes, this.#blocks + this.#pool.bytes);
	}

	/** Takes in the rows of a block for one of the tables: the numbers of their keys, `none` for a row without one. `text` is a key that is a string. */
	addKeys(table: number, groups: Uint32Array, none: number, text: Column | undefined): void {
		let length: ((row: number) => number) | undefined;
		if (text instanceof ColumnString) {
			const { offsets } = text;
			length = (row) => offsets[row + 1]! - offsets[row]!;
		} else if (text instanceof ColumnFixedString) length = () => text.width;
		this.#tables[table]!.add(groups, none, this.#lists, this.#pool, length);
	}

	/** Takes in the columns that are kept of a block. */
	addBlock(columns: readonly CountedColumn[]): void {
		this.#blocks += columns.reduce((sum, { column, type, making }) => sum + columnBytes(column, type, making), blockBytes(columns.length));
	}

	/** Takes in a mark for each row of a block, for rows that cannot be found by key. */
	addMarks(rows: number, making: Making): void {
		this.#blocks += arrayBytes(rows, 1, making) - ARRAY;
	}
}
