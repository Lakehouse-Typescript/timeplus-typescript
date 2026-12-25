/** Sets of rows of any types, as `_distinct`, `group_uniq_array` and others keep them. */
import { type Column, ColumnString, type ColumnVector } from "../columns/index.ts";
import { bytesToString, stringToBytes } from "../common/bstr.ts";
import type { ByteReader, ByteWriter } from "../common/bytes.ts";
import type { DataType } from "../types/index.ts";
import { arenaColumns, arenaRows, isPlain, plainColumn, plainRows } from "./arena-values.ts";
import { BytesTable, columnWords, WordTable, wideHash, writeWords } from "./hash-tables.ts";
import { columnFromWords, numericWidth } from "./numbers.ts";

/** A row outside of a table: words of a number as one integer, or the bytes of the row. */
export type RowKey = bigint | string;

/** What can be done with sets of rows of certain types. The order of rows is that of the tables of Proton. */
export interface RowSets<T = unknown> {
	create(): T;
	sizeOf(set: T): number;
	/** Gives the step that adds a row and tells if it is new. */
	bind(args: readonly Column[]): (set: T, row: number) => boolean;
	/** Adds all rows of `other`. */
	addAll(set: T, other: T): void;
	clone(set: T): T;
	/** The rows as columns. */
	columns(set: T): Column[];
	write(set: T, output: ByteWriter): void;
	read(input: ByteReader): T;

	/** Gives the function that takes a row out of its columns. */
	keys(args: readonly Column[]): (row: number) => RowKey;
	add(set: T, key: RowKey): boolean;
	has(set: T, key: RowKey): boolean;
	columnsOfKeys(keys: readonly RowKey[]): Column[];
	writeKeys(keys: readonly RowKey[], output: ByteWriter): void;
	readKeys(input: ByteReader): RowKey[];
}

const lowWord = (key: bigint): number => Number(BigInt.asIntN(32, key));
const highWord = (key: bigint): number => Number(BigInt.asIntN(32, key >> 32n));

/** The words of the numbers of a column, with 0 for -0: tables of Proton have one place for both. */
function setWords(column: Column): { readonly words: Int32Array; readonly wide: boolean } {
	const { words, wide } = columnWords(column);
	const { kind } = column as ColumnVector;
	if (kind !== "f32" && kind !== "f64") return { words, wide };
	const isMinusZero = (at: number): boolean => words[at] === -0x80000000 && (!wide || words[at - 1] === 0);
	const step = wide ? 2 : 1;
	let changed: Int32Array | undefined;
	for (let at = step - 1; at < words.length; at += step) {
		if (!isMinusZero(at)) continue;
		changed ??= words.slice();
		changed[at] = 0;
	}
	return { words: changed ?? words, wide };
}

class NumberSets implements RowSets<WordTable> {
	readonly #type: DataType;
	readonly #width: number;

	constructor(type: DataType, width: number) {
		this.#type = type;
		this.#width = width;
	}

	create(): WordTable {
		return new WordTable(4);
	}
	sizeOf(set: WordTable): number {
		return set.size;
	}
	bind(args: readonly Column[]): (set: WordTable, row: number) => boolean {
		const { words, wide } = setWords(args[0]!);
		if (wide) return (set, row) => set.add(words[2 * row]!, words[2 * row + 1]!);
		return (set, row) => set.add(words[row]!, 0);
	}
	addAll(set: WordTable, other: WordTable): void {
		set.addAll(other);
	}
	clone(set: WordTable): WordTable {
		return set.clone();
	}
	columns(set: WordTable): Column[] {
		return [columnFromWords(this.#type, set.keys())];
	}
	write(set: WordTable, output: ByteWriter): void {
		set.write(output, this.#width);
	}
	read(input: ByteReader): WordTable {
		return this.create().read(input, this.#width);
	}

	keys(args: readonly Column[]): (row: number) => bigint {
		const { words, wide } = setWords(args[0]!);
		if (wide) return (row) => (BigInt(words[2 * row + 1]! >>> 0) << 32n) | BigInt(words[2 * row]! >>> 0);
		return (row) => BigInt(words[row]! >>> 0);
	}
	add(set: WordTable, key: bigint): boolean {
		return set.add(lowWord(key), highWord(key));
	}
	has(set: WordTable, key: bigint): boolean {
		return set.has(lowWord(key), highWord(key));
	}
	columnsOfKeys(keys: readonly bigint[]): Column[] {
		const words = new Int32Array(2 * keys.length);
		for (let i = 0; i < keys.length; i++) {
			words[2 * i] = lowWord(keys[i]!);
			words[2 * i + 1] = highWord(keys[i]!);
		}
		return [columnFromWords(this.#type, words)];
	}
	writeKeys(keys: readonly bigint[], output: ByteWriter): void {
		output.varUInt(keys.length);
		for (const key of keys) writeWords(output, lowWord(key), highWord(key), this.#width);
	}
	readKeys(input: ByteReader): bigint[] {
		const keys: bigint[] = [];
		for (let rest = input.varUInt(); rest > 0; rest--) {
			let key = 0n;
			for (let i = 0; i < this.#width; i++) key |= BigInt(input.u8()) << BigInt(8 * i);
			keys.push(key);
		}
		return keys;
	}
}

class BytesSets implements RowSets<BytesTable> {
	readonly #types: readonly DataType[];
	/** Bytes of a number, or 0 for other values. */
	readonly #width: number;
	readonly #plain: boolean;
	readonly #degree: number;

	constructor(types: readonly DataType[], width: number, degree: number) {
		this.#types = types;
		this.#width = width;
		this.#degree = degree;
		this.#plain = types.length === 1 && isPlain(types[0]!);
	}

	create(): BytesTable {
		if (this.#width === 0) return new BytesTable(this.#degree);
		return new BytesTable(4, wideHash(this.#width as 16 | 32, this.#types[0]!.id.startsWith("int")), this.#width);
	}
	sizeOf(set: BytesTable): number {
		return set.size;
	}
	bind(args: readonly Column[]): (set: BytesTable, row: number) => boolean {
		const rows = this.#plain ? plainRows(args[0]!) : arenaRows(args);
		return (set, row) => {
			rows.load(row);
			return set.add(rows.bytes, rows.start, rows.end);
		};
	}
	addAll(set: BytesTable, other: BytesTable): void {
		set.addAll(other);
	}
	clone(set: BytesTable): BytesTable {
		return set.clone();
	}
	#columns(keys: Iterable<Uint8Array>): Column[] {
		return this.#plain ? [plainColumn(this.#types[0]!, keys)] : arenaColumns(this.#types, keys);
	}
	columns(set: BytesTable): Column[] {
		if (this.#plain && this.#types[0]!.id === "string") {
			const { offsets, bytes } = set.joinedKeys();
			return [new ColumnString(offsets, bytes)];
		}
		return this.#columns(set.keys());
	}
	write(set: BytesTable, output: ByteWriter): void {
		if (this.#width > 0) set.write(output);
		else set.writeStrings(output);
	}
	read(input: ByteReader): BytesTable {
		const set = this.create();
		return this.#width > 0 ? set.read(input) : set.readStrings(input);
	}

	keys(args: readonly Column[]): (row: number) => string {
		const rows = this.#plain ? plainRows(args[0]!) : arenaRows(args);
		return (row) => {
			rows.load(row);
			return bytesToString(rows.bytes.subarray(rows.start, rows.end));
		};
	}
	add(set: BytesTable, key: string): boolean {
		return set.add(stringToBytes(key));
	}
	has(set: BytesTable, key: string): boolean {
		return set.numberOf(stringToBytes(key)) >= 0;
	}
	columnsOfKeys(keys: readonly string[]): Column[] {
		return this.#columns(keys.map(stringToBytes));
	}
	writeKeys(keys: readonly string[], output: ByteWriter): void {
		output.varUInt(keys.length);
		for (const key of keys) {
			if (this.#width > 0) output.text(key);
			else output.string(key);
		}
	}
	readKeys(input: ByteReader): string[] {
		return Array.from({ length: input.varUInt() }, () => (this.#width > 0 ? input.text(this.#width) : input.string()));
	}
}

/** `bytesDegree` is the size at which tables of other values than numbers start in Proton, as a power of two. */
export function rowSets(types: readonly DataType[], bytesDegree = 4, width = types.length === 1 ? numericWidth(types[0]!) : 0): RowSets {
	return (width > 0 && width <= 8 ? new NumberSets(types[0]!, width) : new BytesSets(types, width, bytesDegree)) as RowSets;
}
