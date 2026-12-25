import {
	type Column,
	type ColumnBuilder,
	ColumnLowCardinality,
	ColumnNullable,
	ColumnVector,
	type LowCardinalityBuilder,
	type Value,
} from "../columns/index.ts";
import type { ByteReader, ByteWriter } from "../common/bytes.ts";
import { DbError } from "../common/errors.ts";
import { type DataType, type LowCardinalityType, removeNullable } from "../types/index.ts";
import { BaseSerialization as Base, type BaseSerialization, readFixed } from "./base.ts";
import type { FormatSettings } from "./format-settings.ts";
import type { BulkReadOptions, BulkWriteOptions, Serialization, Substream, SubstreamPath, TextMode } from "./serialization.ts";

const keysStream: Substream = { kind: "dictionary_keys" };
const indexesStream: Substream = { kind: "dictionary_indexes" };

/** The only version of the layout of the dictionary. */
const keyVersion = 1n;

/** Flags in front of a piece of indexes, above the number for their width. */
const needsGlobalDictionary = 1 << 8;
const hasAdditionalKeys = 1 << 9;
const updatesDictionary = 1 << 10;

/** Distinct values in the order in which Proton keeps them: null first if there is one, the default value, and then as they come. */
class Dictionary {
	readonly #type: DataType;
	readonly #nullable: boolean;
	readonly #positions = new Map<Value, number>();
	#builder: ColumnBuilder;
	/** Values without null, whose place has a default value. */
	size: number;

	constructor(type: DataType) {
		this.#nullable = type.id === "nullable";
		this.#type = removeNullable(type);
		this.#builder = this.#type.builder();
		this.size = this.#nullable ? 2 : 1;
		for (let i = 0; i < this.size; i++) this.#builder.appendDefault();
	}

	/** The place of a value that is there, or -1. */
	find(column: Column, row: number): number {
		if (column.isNullAt(row)) return 0;
		const plain = column instanceof ColumnNullable ? column.nested : column;
		if (plain.isDefaultAt(row)) return this.#nullable ? 1 : 0;
		return this.#positions.get(plain.get(row)) ?? -1;
	}

	add(column: Column, row: number): number {
		const plain = column instanceof ColumnNullable ? column.nested : column;
		this.#builder.appendFrom(plain, row);
		this.#positions.set(plain.get(row), this.size);
		return this.size++;
	}

	finish(): Column {
		return this.#builder.finish();
	}
}

interface WriteState {
	/** The dictionary of the file that is written now; native data has none. */
	dictionary: Dictionary | undefined;
	started: boolean;
}

interface ReadState {
	dictionary: Column | undefined;
	additional: Column | undefined;
	/** Rows of the piece of indexes that were not asked for yet. */
	pending: number;
	/** log2 of the width of an index. */
	width: number;
	flags: number;
	update: boolean;
}

export class LowCardinalitySerialization extends Base {
	declare readonly type: LowCardinalityType;
	/** Of the type inside of `low_cardinality(…)`. */
	readonly nested: BaseSerialization;
	/** Of that type without null. */
	readonly keys: Serialization;

	constructor(type: LowCardinalityType, nested: BaseSerialization, keys: Serialization) {
		super(type);
		this.nested = nested;
		this.keys = keys;
	}

	streams(path: SubstreamPath, visit: (path: SubstreamPath) => void): void {
		visit([...path, keysStream]);
		visit([...path, indexesStream]);
	}

	#writeKeys(keys: Column, output: ByteWriter, options: BulkWriteOptions): void {
		output.u64(BigInt(keys.size));
		this.keys.writeBulk(keys, 0, keys.size, [], { ...options, stream: () => output }, undefined);
	}

	#readKeys(input: ByteReader, options: BulkReadOptions): Column {
		return this.keys.readBulk(Number(input.u64()), [], { ...options, stream: () => input }, undefined);
	}

	override writePrefix(_column: Column, path: SubstreamPath, options: BulkWriteOptions): unknown {
		options.stream([...path, keysStream])?.u64(keyVersion);
		return { dictionary: undefined, started: false } satisfies WriteState;
	}

	writeBulk(column: Column, start: number, end: number, path: SubstreamPath, options: BulkWriteOptions, state: unknown): void {
		const written = state as WriteState;
		const keysOutput = options.stream([...path, keysStream]);
		const output = options.stream([...path, indexesStream]);
		if (!keysOutput || !output) return;
		const limit = options.dictionaryLimit ?? 0;
		let flags = 0;
		if (limit === 0 ? !written.started : !written.dictionary) flags |= updatesDictionary;
		written.started = true;
		if (limit !== 0) written.dictionary ??= new Dictionary(this.type.nested);
		if (end <= start) return;

		const { dictionary, indexes } = column as ColumnLowCardinality;
		// Without a limit all values go with the indexes, and otherwise those for which the dictionary has no room.
		const main = written.dictionary ?? new Dictionary(this.type.nested);
		const overflow: number[] = [];
		const overflowPlaces = new Map<Value, number>();
		const values = new Uint32Array(end - start);
		const place = (key: number): number => {
			const found = main.find(dictionary, key);
			if (found >= 0) return found;
			if (limit === 0 || main.size < limit) return main.add(dictionary, key);
			const value = dictionary.get(key);
			let position = overflowPlaces.get(value);
			if (position === undefined) {
				position = overflow.length;
				overflow.push(key);
				overflowPlaces.set(value, position);
			}
			return main.size + position;
		};
		if (dictionary.size <= 2 * (end - start) + 1024) {
			const known = new Int32Array(dictionary.size).fill(-1);
			for (let row = start; row < end; row++) {
				const key = indexes[row]!;
				let position = known[key]!;
				if (position < 0) {
					position = place(key);
					known[key] = position;
				}
				values[row - start] = position;
			}
		} else {
			const known = new Map<number, number>();
			for (let row = start; row < end; row++) {
				const key = indexes[row]!;
				let position = known.get(key);
				if (position === undefined) {
					position = place(key);
					known.set(key, position);
				}
				values[row - start] = position;
			}
		}

		const total = main.size + overflow.length;
		const width = total <= 0xff ? 0 : total <= 0xffff ? 1 : 2;
		let additional: Column | undefined;
		if (limit === 0) additional = main.finish();
		else {
			flags |= needsGlobalDictionary;
			if (overflow.length > 0) {
				const keys = dictionary.gather(Uint32Array.from(overflow));
				additional = keys instanceof ColumnNullable ? keys.nested : keys;
			}
		}
		if (additional) flags |= hasAdditionalKeys;
		output.u64(BigInt(width | flags));
		if (limit !== 0 && !options.singleDictionary && main.size >= limit) {
			this.#writeKeys(main.finish(), keysOutput, options);
			written.dictionary = undefined;
		}
		if (additional) this.#writeKeys(additional, output, options);
		output.u64(BigInt(values.length));
		output.raw(width === 0 ? new Uint8Array(values) : width === 1 ? new Uint16Array(values) : values);
	}

	override writeSuffix(path: SubstreamPath, options: BulkWriteOptions, state: unknown): void {
		const written = state as WriteState;
		if (!written.dictionary) return;
		const output = options.stream([...path, keysStream]);
		if (output) this.#writeKeys(written.dictionary.finish(), output, options);
		written.dictionary = undefined;
	}

	override readPrefix(path: SubstreamPath, options: BulkReadOptions): unknown {
		const input = options.stream([...path, keysStream]);
		if (input && input.u64() !== keyVersion) {
			throw new DbError("INCORRECT_DATA", "Invalid version for SerializationLowCardinality key column.");
		}
		return { dictionary: undefined, additional: undefined, pending: 0, width: 0, flags: 0, update: false } satisfies ReadState;
	}

	/** Reads what stands in front of the indexes. */
	#readHeader(input: ByteReader, keysInput: ByteReader, state: ReadState, options: BulkReadOptions): void {
		const type = Number(input.u64());
		state.width = type & 0xff;
		state.flags = type;
		if (type >= updatesDictionary * 2 || state.width > 3) {
			throw new DbError("INCORRECT_DATA", "Invalid type for SerializationLowCardinality index column.");
		}
		if ((type & needsGlobalDictionary) !== 0) {
			if (options.native) {
				throw new DbError("INCORRECT_DATA", "low_cardinality indexes serialization type for Native format cannot use global dictionary");
			}
			if (!state.dictionary || (type & updatesDictionary) !== 0 || state.update) {
				state.dictionary = this.#withNull(this.#readKeys(keysInput, options), true);
				state.update = false;
			}
		}
		state.additional = undefined;
		if ((type & hasAdditionalKeys) !== 0) {
			state.additional = this.#withNull(this.#readKeys(input, options), (type & needsGlobalDictionary) === 0);
		}
		state.pending = Number(input.u64());
	}

	/** Adds the map of nulls to keys: the first one is null if they are a whole dictionary. */
	#withNull(keys: Column, isDictionary: boolean): Column {
		if (this.type.nested.id !== "nullable") return keys;
		const nulls = new Uint8Array(keys.size);
		if (isDictionary && nulls.length > 0) nulls[0] = 1;
		return new ColumnNullable(keys, nulls);
	}

	#readIndexes(input: ByteReader, rows: number, width: number): Uint32Array {
		const buffer = readFixed(input, rows, 1 << width);
		if (width === 0) return new Uint32Array(new Uint8Array(buffer));
		if (width === 1) return new Uint32Array(new Uint16Array(buffer));
		const words = new Uint32Array(buffer);
		return width === 2 ? words : words.filter((_, i) => i % 2 === 0);
	}

	readBulk(rows: number, path: SubstreamPath, options: BulkReadOptions, state: unknown): Column {
		const keysInput = options.stream([...path, keysStream]);
		const input = options.stream([...path, indexesStream]);
		const read = state as ReadState;
		if (!keysInput || !input) return this.type.createColumn();
		if (options.continuous === false) {
			read.pending = 0;
			read.update = true;
		}
		const parts: ColumnLowCardinality[] = [];
		for (let left = rows; left > 0; ) {
			if (read.pending === 0) {
				if (input.atEnd) break;
				this.#readHeader(input, keysInput, read, options);
				if (read.pending === 0) continue;
			}
			const count = Math.min(left, read.pending);
			const indexes = this.#readIndexes(input, count, read.width);
			parts.push(new ColumnLowCardinality(this.#dictionaryFor(read), indexes));
			if (indexes.length < count) break;
			left -= count;
			read.pending -= count;
		}
		if (parts.length === 1) return checkIndexes(parts[0]!);
		const builder = this.type.builder(rows);
		for (const part of parts) builder.appendRange(checkIndexes(part), 0, part.size);
		return builder.finish();
	}

	/** The keys that indexes of the piece mean: those of the dictionary, then those that came with the indexes. */
	#dictionaryFor(state: ReadState): Column {
		const { dictionary, additional, flags } = state;
		if ((flags & needsGlobalDictionary) === 0) {
			if (!additional) throw new DbError("INCORRECT_DATA", "No additional keys found.");
			return additional;
		}
		if (!additional) return dictionary!;
		const builder = dictionary!.builder(dictionary!.size + additional.size);
		builder.appendRange(dictionary!, 0, dictionary!.size);
		builder.appendRange(additional, 0, additional.size);
		return builder.finish();
	}

	writeBinary(column: Column, row: number, output: ByteWriter, settings: FormatSettings): void {
		const { dictionary, indexes } = column as ColumnLowCardinality;
		this.nested.writeBinary(dictionary, indexes[row]!, output, settings);
	}

	readBinary(input: ByteReader, output: ColumnBuilder, settings: FormatSettings): void {
		(output as LowCardinalityBuilder).appendRead((builder) => {
			this.nested.readBinary(input, builder, settings);
			return true;
		});
	}

	writeText(mode: TextMode, column: Column, row: number, output: ByteWriter, settings: FormatSettings): void {
		const { dictionary, indexes } = column as ColumnLowCardinality;
		this.nested.writeText(mode, dictionary, indexes[row]!, output, settings);
	}

	parse(mode: TextMode, input: ByteReader, output: ColumnBuilder, settings: FormatSettings, strict: boolean): boolean {
		return (output as LowCardinalityBuilder).appendRead((builder) => this.nested.parse(mode, input, builder, settings, strict));
	}
}

/** Checks that all indexes are in the dictionary, because data from outside may be wrong. */
function checkIndexes(column: ColumnLowCardinality): ColumnLowCardinality {
	const { size } = column.dictionary;
	const { indexes } = column;
	let largest = 0;
	for (let i = 0; i < indexes.length; i++) if (indexes[i]! > largest) largest = indexes[i]!;
	if (indexes.length === 0 || largest < size) return column;
	const wrong = indexes.find((index) => index >= size);
	throw new DbError("INCORRECT_DATA", `Index ${wrong} of low_cardinality column is out of range of dictionary with size ${size}`);
}

/** The sizes of arrays and the like as a column of uint64, made of 32-bit numbers. */
export function widen(values: Uint32Array): ColumnVector {
	const words = new Uint32Array(values.length * 2);
	for (let i = 0; i < values.length; i++) words[2 * i] = values[i]!;
	return new ColumnVector("u64", new BigUint64Array(words.buffer));
}
