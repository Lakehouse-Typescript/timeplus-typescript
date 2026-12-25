import {
	type Column,
	type ColumnArray,
	type ColumnBuilder,
	type ColumnFixedString,
	type ColumnLowCardinality,
	type ColumnMap,
	ColumnNullable,
	ColumnString,
	type ColumnTuple,
	type ColumnVector,
	type ColumnWide,
	type Value,
} from "../../columns/index.ts";
import type { Header } from "../../common/block.ts";
import { DbError } from "../../common/errors.ts";
import {
	type ArrayType,
	type DataType,
	type DateTime64Type,
	type DecimalType,
	type FixedStringType,
	type LowCardinalityType,
	type MapType,
	type NullableType,
	removeNullable,
	type TupleType,
} from "../../types/index.ts";
import type { ArrayData } from "./array-data.ts";
import { type ArrowField, type ArrowType, arrow, arrowField, type TimeUnit } from "./types.ts";

/** Turns columns of ours into arrays of Arrow. */

export interface ToArrowOptions {
	/** For messages. */
	readonly format: string;
	readonly stringAsString: boolean;
	readonly fixedStringAsFixedBytes: boolean;
	readonly lowCardinalityAsDictionary: boolean;
	readonly signedIndexes: boolean;
	readonly longIndexes: boolean;
}

/** Makes the arrays of one column. Null rows are marked with 1. */
type Convert = (column: Column, nulls: Uint8Array | undefined) => ArrayData;

interface Plan {
	readonly type: ArrowType;
	readonly convert: Convert;
}

const bytesOf = ({ buffer, byteOffset, byteLength }: ArrayBufferView): Uint8Array =>
	new Uint8Array(buffer as ArrayBuffer, byteOffset, byteLength);

const countOf = (nulls: Uint8Array | undefined): number => {
	let count = 0;
	if (nulls) for (let i = 0; i < nulls.length; i++) count += nulls[i]!;
	return count;
};

/** Packs numbers that are 0 or 1 into bits; `flip` is 1 to turn them around. */
function packBits(values: Uint8Array, flip: number): Uint8Array {
	const { length } = values;
	const bits = new Uint8Array((length + 7) >> 3);
	const whole = length & ~7;
	let at = 0;
	for (let i = 0; i < whole; i += 8) {
		bits[at++] =
			(values[i]! ^ flip) |
			((values[i + 1]! ^ flip) << 1) |
			((values[i + 2]! ^ flip) << 2) |
			((values[i + 3]! ^ flip) << 3) |
			((values[i + 4]! ^ flip) << 4) |
			((values[i + 5]! ^ flip) << 5) |
			((values[i + 6]! ^ flip) << 6) |
			((values[i + 7]! ^ flip) << 7);
	}
	for (let i = whole; i < length; i++) bits[at]! |= (values[i]! ^ flip) << (i & 7);
	return bits;
}

/** An array without parts: its rows are what `buffers` hold behind the bits of the nulls. */
function leaf(type: ArrowType, length: number, nulls: Uint8Array | undefined, buffers: readonly Uint8Array[]): ArrayData {
	const nullCount = countOf(nulls);
	return { type, length, nullCount, buffers: [nullCount > 0 ? packBits(nulls!, 1) : undefined, ...buffers], children: [] };
}

/** Bytes of rows with `width` bytes each, with zeros where rows are null. */
function withoutNulls(bytes: Uint8Array, width: number, nulls: Uint8Array | undefined): Uint8Array {
	if (!nulls || countOf(nulls) === 0) return bytes;
	const kept = bytes.slice();
	for (let i = 0; i < nulls.length; i++) if (nulls[i] === 1) kept.fill(0, i * width, (i + 1) * width);
	return kept;
}

/** Numbers as they are; what null rows hold does not matter to anybody. */
const numbers =
	(type: ArrowType): Convert =>
	(column, nulls) =>
		leaf(type, column.size, nulls, [bytesOf((column as ColumnVector).data)]);

/** The same with zeros in null rows. */
const cleanNumbers =
	(type: ArrowType, width: number): Convert =>
	(column, nulls) =>
		leaf(type, column.size, nulls, [withoutNulls(bytesOf((column as ColumnVector).data), width, nulls)]);

const fixedBytes =
	(type: ArrowType): Convert =>
	(column, nulls) =>
		leaf(type, column.size, nulls, [bytesOf("chars" in column ? (column as ColumnFixedString).chars : (column as ColumnWide).data)]);

const bools: Convert = (column, nulls) => {
	let data = (column as ColumnVector).data as Uint8Array;
	if (data.some((value) => value > 1)) data = data.map((value) => (value === 0 ? 0 : 1));
	return leaf(arrow.bool, column.size, nulls, [packBits(data, 0)]);
};

const texts =
	(type: ArrowType): Convert =>
	(column, nulls) => {
		const { offsets, chars, size } = column as ColumnString;
		const first = offsets[0]!;
		let ends: Uint32Array = new Uint32Array(offsets.subarray(0, size + 1));
		let bytes = chars.subarray(first, offsets[size]!);
		if (nulls && countOf(nulls) > 0) {
			const kept = new Uint8Array(bytes.length);
			ends = new Uint32Array(size + 1);
			let at = 0;
			for (let i = 0; i < size; i++) {
				if (nulls[i] === 0) {
					kept.set(chars.subarray(offsets[i]!, offsets[i + 1]!), at);
					at += offsets[i + 1]! - offsets[i]!;
				}
				ends[i + 1] = at;
			}
			bytes = kept.subarray(0, at);
		} else if (first !== 0) for (let i = 0; i <= size; i++) ends[i]! -= first;
		return leaf(type, size, nulls, [bytesOf(ends), bytes]);
	};

/** Texts of one length in a type that has room for others. */
const fixedTexts = (type: ArrowType, width: number): Convert => {
	const convert = texts(type);
	return (column, nulls) => {
		const { chars, size } = column as ColumnFixedString;
		const offsets = new Uint32Array(size + 1);
		for (let i = 1; i <= size; i++) offsets[i] = i * width;
		return convert(new ColumnString(offsets, chars), nulls);
	};
};

/** Decimals have 16 or 32 bytes in Arrow. */
const decimals =
	(type: ArrowType): Convert =>
	(column, nulls) => {
		if (column.kind === "i256" || column.kind === "i128") {
			const { data, words } = column as ColumnWide;
			return leaf(type, column.size, nulls, [withoutNulls(bytesOf(data), words * 8, nulls)]);
		}
		const { data } = column as ColumnVector;
		const { length } = data;
		const wide = new Int32Array(length * 4);
		if (column.kind === "i32") {
			for (let i = 0; i < length; i++) {
				if (nulls?.[i] === 1) continue;
				const value = data[i] as number;
				wide[i * 4] = value;
				wide.fill(value >> 31, i * 4 + 1, i * 4 + 4);
			}
		} else {
			const words = new Int32Array(data.buffer, data.byteOffset, length * 2);
			for (let i = 0; i < length; i++) {
				if (nulls?.[i] === 1) continue;
				const high = words[2 * i + 1]!;
				wide[i * 4] = words[2 * i]!;
				wide[i * 4 + 1] = high;
				wide[i * 4 + 2] = wide[i * 4 + 3] = high >> 31;
			}
		}
		return leaf(type, length, nulls, [bytesOf(wide)]);
	};

const mostTime = (1n << 63n) - 1n;

/** Times whose scale is between those that Arrow has get more digits. */
function times(type: ArrowType, scale: number): Convert {
	const plain = cleanNumbers(type, 8);
	if (scale % 3 === 0) return plain;
	const factor = 10n ** BigInt(3 - (scale % 3));
	const highest = mostTime / factor;
	return (column, nulls) => {
		const { data } = column as ColumnVector;
		const scaled = new BigInt64Array(data.length);
		for (let i = 0; i < data.length; i++) {
			if (nulls?.[i] === 1) continue;
			const value = data[i] as bigint;
			if (value > highest || value < -highest) throw new DbError("DECIMAL_OVERFLOW", "Decimal math overflow");
			scaled[i] = value * factor;
		}
		return leaf(type, data.length, nulls, [bytesOf(scaled)]);
	};
}

/** Offsets that start at 0, and the elements that belong to them. */
function elementsOf(column: ColumnArray): { offsets: Uint32Array; data: Column } {
	const { offsets, data, size } = column;
	const first = offsets[0]!;
	const last = offsets[size]!;
	const own = new Uint32Array(offsets.subarray(0, size + 1));
	if (first !== 0) for (let i = 0; i <= size; i++) own[i]! -= first;
	return { offsets: own, data: first === 0 && last === data.size ? data : data.slice(first, last) };
}

/** Values of all blocks so far, in the order in which they came. */
class Dictionary {
	readonly #convert: Convert;
	readonly #places = new Map<Value, number>();
	readonly #isNullable: boolean;
	#builder: ColumnBuilder;
	#size = 1;
	#array: ArrayData | undefined;

	constructor(type: DataType, convert: Convert) {
		this.#isNullable = type.id === "nullable";
		this.#builder = removeNullable(type).builder();
		// The default value is always there, and always the first one.
		this.#builder.appendDefault();
		this.#convert = convert;
	}

	/** Gives the places of the rows of a column. */
	indexes({ dictionary, indexes }: ColumnLowCardinality): { places: Int32Array; nulls: Uint8Array | undefined } {
		const { length } = indexes;
		const known = new Int32Array(dictionary.size).fill(-1);
		const plain = dictionary instanceof ColumnNullable ? dictionary.nested : dictionary;
		const places = new Int32Array(length);
		const nulls = this.#isNullable ? new Uint8Array(length) : undefined;
		for (let row = 0; row < length; row++) {
			const index = indexes[row]!;
			if (nulls && dictionary.isNullAt(index)) {
				nulls[row] = 1;
				places[row] = -1;
				continue;
			}
			let place = known[index]!;
			if (place < 0) known[index] = place = this.#placeOf(plain, index);
			places[row] = place;
		}
		return { places, nulls };
	}

	#placeOf(values: Column, row: number): number {
		if (values.isDefaultAt(row)) return 0;
		const value = values.get(row);
		let place = this.#places.get(value);
		if (place === undefined) {
			place = this.#size++;
			this.#places.set(value, place);
			this.#builder.appendFrom(values, row);
			this.#array = undefined;
		}
		return place;
	}

	/** All values; the same object as long as no other values come. */
	array(): ArrayData {
		if (!this.#array) {
			const values = this.#builder.finish();
			this.#builder = values.builder(values.size);
			this.#builder.appendRange(values, 0, values.size);
			this.#array = this.#convert(values, undefined);
		}
		return this.#array;
	}
}

const dictionaryValues: ReadonlySet<string> = new Set([
	"uint8",
	"int8",
	"uint16",
	"int16",
	"uint32",
	"int32",
	"uint64",
	"int64",
	"float",
	"double",
	"binary",
	"utf8",
]);

const unitOf = (scale: number): TimeUnit => (scale === 0 ? "s" : scale <= 3 ? "ms" : scale <= 6 ? "us" : "ns");

const simple: Readonly<Record<string, Plan>> = {
	uint8: { type: arrow.uint8, convert: numbers(arrow.uint8) },
	int8: { type: arrow.int8, convert: numbers(arrow.int8) },
	enum8: { type: arrow.int8, convert: numbers(arrow.int8) },
	uint16: { type: arrow.uint16, convert: numbers(arrow.uint16) },
	int16: { type: arrow.int16, convert: numbers(arrow.int16) },
	enum16: { type: arrow.int16, convert: numbers(arrow.int16) },
	uint32: { type: arrow.uint32, convert: numbers(arrow.uint32) },
	int32: { type: arrow.int32, convert: numbers(arrow.int32) },
	uint64: { type: arrow.uint64, convert: numbers(arrow.uint64) },
	int64: { type: arrow.int64, convert: numbers(arrow.int64) },
	float32: { type: arrow.float, convert: numbers(arrow.float) },
	float64: { type: arrow.double, convert: numbers(arrow.double) },
	ipv4: { type: arrow.uint32, convert: numbers(arrow.uint32) },
	// Proton does not write days as days, and seconds need no milliseconds.
	date: { type: arrow.uint16, convert: cleanNumbers(arrow.uint16, 2) },
	datetime: { type: arrow.uint32, convert: cleanNumbers(arrow.uint32, 4) },
	date32: { type: arrow.date32, convert: cleanNumbers(arrow.date32, 4) },
	bool: { type: arrow.bool, convert: bools },
	ipv6: { type: arrow.fixedBinary(16), convert: fixedBytes(arrow.fixedBinary(16)) },
	int128: { type: arrow.fixedBinary(16), convert: fixedBytes(arrow.fixedBinary(16)) },
	uint128: { type: arrow.fixedBinary(16), convert: fixedBytes(arrow.fixedBinary(16)) },
	int256: { type: arrow.fixedBinary(32), convert: fixedBytes(arrow.fixedBinary(32)) },
	uint256: { type: arrow.fixedBinary(32), convert: fixedBytes(arrow.fixedBinary(32)) },
};

/** Finds out how a column is written. From the first type that can be null on, all fields around and behind it can be null. */
class Planner {
	readonly #options: ToArrowOptions;
	isNullable = false;

	constructor(options: ToArrowOptions) {
		this.#options = options;
	}

	plan(type: DataType, name: string): Plan {
		const { stringAsString, fixedStringAsFixedBytes, lowCardinalityAsDictionary, format } = this.#options;
		const text = stringAsString ? arrow.utf8 : arrow.binary;
		switch (type.id) {
			case "nullable": {
				const { type: value, convert } = this.plan((type as NullableType).nested, name);
				this.isNullable = true;
				return { type: value, convert: (column) => convert((column as ColumnNullable).nested, (column as ColumnNullable).nulls) };
			}
			case "string":
				return { type: text, convert: texts(text) };
			case "fixed_string": {
				const { width } = type as FixedStringType;
				if (!fixedStringAsFixedBytes) return { type: text, convert: fixedTexts(text, width) };
				const bytes = arrow.fixedBinary(width);
				return { type: bytes, convert: fixedBytes(bytes) };
			}
			case "decimal32":
			case "decimal64":
			case "decimal128":
			case "decimal256": {
				const { precision, scale } = type as DecimalType;
				const decimal = arrow.decimal(precision, scale);
				return { type: decimal, convert: decimals(decimal) };
			}
			case "datetime64": {
				const { scale, timeZone } = type as DateTime64Type;
				const time = arrow.timestamp(unitOf(scale), timeZone);
				return { type: time, convert: times(time, scale) };
			}
			case "array":
				return this.#array((type as ArrayType).nested, name);
			case "map":
				return this.#map(type as MapType, name);
			case "tuple":
				return this.#tuple(type as TupleType);
			case "low_cardinality": {
				const { nested } = type as LowCardinalityType;
				if (lowCardinalityAsDictionary) return this.#dictionary(type as LowCardinalityType, name);
				const { type: value, convert } = this.plan(nested, name);
				return { type: value, convert: (column, nulls) => convert((column as ColumnLowCardinality).decode(), nulls) };
			}
		}
		const found = simple[type.id];
		if (found) return found;
		throw new DbError(
			"UNKNOWN_TYPE",
			`The type '${type.name}' of a column '${name}' is not supported for conversion into ${format} data format.`,
		);
	}

	#array(element: DataType, name: string): Plan {
		const { type: item, convert } = this.plan(element, name);
		const type = arrow.list(arrowField("item", item, true));
		return { type, convert: (column) => listOf(type, column as ColumnArray, (data) => convert(data, undefined)) };
	}

	#map({ key, value }: MapType, name: string): Plan {
		const keys = this.plan(key, name);
		const values = this.plan(value, name);
		const entry = arrow.struct([arrowField("key", keys.type, false), arrowField("value", values.type, true)]);
		const type = arrow.map(arrowField("entries", entry, false));
		return {
			type,
			convert: (column) =>
				listOf(type, (column as ColumnMap).nested, (data) => {
					const [first, second] = (data as ColumnTuple).elements;
					return {
						type: entry,
						length: data.size,
						nullCount: 0,
						buffers: [undefined],
						children: [keys.convert(first!, undefined), values.convert(second!, undefined)],
					};
				}),
		};
	}

	#tuple({ elements, names }: TupleType): Plan {
		const plans: Plan[] = [];
		const fields = elements.map((element, i): ArrowField => {
			const plan = this.plan(element, names[i]!);
			plans.push(plan);
			return arrowField(names[i]!, plan.type, this.isNullable);
		});
		const type = arrow.struct(fields);
		return {
			type,
			convert: (column, nulls) => ({
				type,
				length: column.size,
				nullCount: 0,
				buffers: [undefined],
				children: plans.map(({ convert }, i) => convert((column as ColumnTuple).elements[i]!, nulls)),
			}),
		};
	}

	#dictionary(whole: LowCardinalityType, name: string): Plan {
		const { signedIndexes, longIndexes } = this.#options;
		const { type: value, convert } = this.plan(whole.nested, name);
		const index = longIndexes ? (signedIndexes ? arrow.int64 : arrow.uint64) : signedIndexes ? arrow.int32 : arrow.uint32;
		const type: ArrowType = { id: "dictionary", index, value };
		// The dictionary itself holds no null, and the plan for nullable types wants such columns.
		const plain: Convert =
			whole.nested.id === "nullable" ? (column) => convert(new ColumnNullable(column, new Uint8Array(column.size)), undefined) : convert;
		const dictionary = new Dictionary(whole.nested, plain);
		return {
			type,
			convert: (column) => {
				if (!dictionaryValues.has(value.id)) throw new DbError("LOGICAL_ERROR", `Cannot fill arrow array with ${whole.name} data.`);
				const { places, nulls } = dictionary.indexes(column as ColumnLowCardinality);
				const data = leaf(type, places.length, nulls, [longIndexes ? longNumbers(places) : bytesOf(places)]);
				data.dictionary = { parts: [dictionary.array()] };
				return data;
			},
		};
	}
}

function longNumbers(values: Int32Array): Uint8Array {
	const words = new Int32Array(values.length * 2);
	for (let i = 0; i < values.length; i++) {
		words[2 * i] = values[i]!;
		words[2 * i + 1] = values[i]! >> 31;
	}
	return bytesOf(words);
}

function listOf(type: ArrowType, column: ColumnArray, convert: (data: Column) => ArrayData): ArrayData {
	const { offsets, data } = elementsOf(column);
	return { type, length: column.size, nullCount: 0, buffers: [undefined, bytesOf(offsets)], children: [convert(data)] };
}

/** Turns the columns of a header into arrays, block by block. Dictionaries grow from one block to the next. */
export class ToArrow {
	readonly fields: readonly ArrowField[];
	readonly #plans: readonly Plan[];

	constructor(header: Header, options: ToArrowOptions) {
		const plans: Plan[] = [];
		this.fields = header.map(({ name, type }) => {
			const planner = new Planner(options);
			const plan = planner.plan(type, name);
			plans.push(plan);
			return arrowField(name, plan.type, planner.isNullable);
		});
		this.#plans = plans;
	}

	convert(columns: readonly Column[]): ArrayData[] {
		return this.#plans.map(({ convert }, i) => convert(columns[i]!.full(), undefined));
	}
}
