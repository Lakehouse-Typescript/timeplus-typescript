import {
	type Column,
	ColumnArray,
	ColumnFixedString,
	ColumnLowCardinality,
	ColumnMap,
	ColumnNothing,
	ColumnNullable,
	ColumnString,
	ColumnTuple,
	ColumnVector,
	ColumnWide,
	type VectorKind,
	type WideKind,
} from "../../columns/index.ts";
import type { Header, NameAndType } from "../../common/block.ts";
import { DbError } from "../../common/errors.ts";
import type { FormatSettings } from "../../serialization/index.ts";
import { nullableEverywhere } from "../../serialization/infer-type.ts";
import {
	ArrayType,
	type DataType,
	DateTime64Type,
	DateTimeType,
	DecimalType,
	FixedStringType,
	isArray,
	isLowCardinality,
	isMap,
	isNullable,
	isTuple,
	LowCardinalityType,
	MapType,
	makeNullable,
	NullableType,
	removeNullable,
	TupleType,
	types,
} from "../../types/index.ts";
import type { MissingValues } from "../missing-values.ts";
import type { CastColumn } from "../native.ts";
import { type ArrowArray, type ArrowBatch, type ArrowField, type ArrowId, arrowTypeName, unitScale } from "./types.ts";

/** Turns columns of Arrow into columns of ours. Arrow, Parquet and ORC all read this way. */

interface Read {
	readonly type: DataType;
	readonly column: Column;
}

const numbers: Partial<Record<ArrowId, DataType>> = {
	int8: types.int8,
	int16: types.int16,
	int32: types.int32,
	int64: types.int64,
	uint8: types.uint8,
	uint16: types.uint16,
	uint32: types.uint32,
	uint64: types.uint64,
	halffloat: types.float32,
	float: types.float32,
	double: types.float64,
	duration: types.int64,
};

const wideKinds: Readonly<Record<string, readonly [kind: WideKind, bytes: number]>> = {
	int128: ["i128", 16],
	uint128: ["u128", 16],
	int256: ["i256", 32],
	uint256: ["u256", 32],
	decimal256: ["i256", 32],
};

/** The last day that the calendar of Proton has. */
const lastDay = 120_530;

const wrongType = (text: string): DbError => new DbError("BAD_ARGUMENTS", text);

/** Bytes as words of 64 bits; copies them if they do not start at a multiple of 8. */
function wordsOf(bytes: Uint8Array): BigUint64Array {
	const aligned = bytes.byteOffset % 8 === 0 ? bytes : bytes.slice();
	return new BigUint64Array(aligned.buffer, aligned.byteOffset, bytes.length >> 3);
}

/** Texts that all have `width` bytes, without what null rows hold. */
function sameWidthChars(column: ColumnString, width: number, nulls: Uint8Array | undefined): Uint8Array | number {
	const { offsets, chars, size } = column;
	let isEven = true;
	for (let i = 0; i < size; i++) {
		const length = offsets[i + 1]! - offsets[i]!;
		if (length === width) continue;
		if (nulls?.[i] !== 1) return length;
		isEven = false;
	}
	if (isEven) return chars.subarray(offsets[0]!, offsets[size]!);
	const all = new Uint8Array(size * width);
	for (let i = 0; i < size; i++) if (nulls![i] === 0) all.set(chars.subarray(offsets[i]!, offsets[i]! + width), i * width);
	return all;
}

export interface FromArrowOptions {
	/** `Parquet`, `Arrow` or `ORC`, for messages. */
	readonly format: string;
	readonly allowsMissing: boolean;
	readonly ignoresCase: boolean;
	readonly nullIsDefault: boolean;
	readonly cast: CastColumn | undefined;
}

class ArrowReader {
	readonly #format: string;
	/** Dictionaries that several batches have in common. */
	readonly #dictionaries = new WeakMap<ArrowArray, Read>();
	/** Types that are not supported are left out instead of being an error. */
	readonly #skips: boolean;
	readonly #allowsNull: boolean;
	readonly #cast: CastColumn | undefined;

	constructor(format: string, skips: boolean, allowsNull: boolean, cast?: CastColumn) {
		this.#format = format;
		this.#skips = skips;
		this.#allowsNull = allowsNull;
		this.#cast = cast;
	}

	/** The column that an array makes; undefined if its type is to be skipped. */
	read(array: ArrowArray, name: string, hint: DataType | undefined, isEntry = false): Read | undefined {
		const { type, nulls } = array;
		const { id } = type;
		if (
			(nulls || (hint && isNullable(hint))) &&
			id !== "list" &&
			id !== "map" &&
			id !== "struct" &&
			id !== "dictionary" &&
			this.#canWrap(array)
		) {
			const read = this.#plain(array, name, hint && removeNullable(hint));
			if (!read) return undefined;
			return { type: new NullableType(read.type), column: new ColumnNullable(read.column, nulls ?? new Uint8Array(array.length)) };
		}
		switch (id) {
			case "list": {
				const values = this.read(array.children![0]!, name, hint && isArray(hint) ? hint.nested : undefined);
				return values && { type: new ArrayType(values.type), column: new ColumnArray(array.offsets!, values.column) };
			}
			case "map": {
				const wanted = hint && isMap(hint) ? hint : undefined;
				const entries = this.read(array.children![0]!, name, wanted?.nested.nested, true);
				if (!entries) return undefined;
				let [keys, values] = (entries.column as ColumnTuple).elements;
				let [key, value] = (entries.type as TupleType).elements;
				if (wanted && !wanted.key.equals(key!) && this.#cast) {
					keys = this.#cast(keys!, key!, wanted.key);
					key = wanted.key;
				}
				return { type: new MapType(key!, value!), column: ColumnMap.from(array.offsets!, keys!, values!) };
			}
			case "struct":
				return this.#struct(array, type.fields, hint && isTuple(hint) ? hint : undefined, isEntry);
			case "dictionary":
				return this.#dictionary(array, name, hint);
			default:
				return this.#plain(array, name, hint);
		}
	}

	/** Null without any type has no values that something could be wrapped around. */
	#canWrap(array: ArrowArray): boolean {
		return array.type.id !== "null" || this.#allowsNull;
	}

	#struct(array: ArrowArray, fields: readonly ArrowField[], hint: TupleType | undefined, isEntry: boolean): Read | undefined {
		const elements: Read[] = [];
		for (const [i, field] of fields.entries()) {
			let wanted: DataType | undefined;
			if (hint) wanted = hint.elements[hint.hasNames && !isEntry ? hint.names.indexOf(field.name) : i];
			const element = this.read(array.children![i]!, field.name, wanted);
			if (!element) return undefined;
			elements.push(element);
		}
		if (elements.length === 0) {
			throw new DbError("LOGICAL_ERROR", "This function cannot be used to construct empty tuple. It is a bug");
		}
		return {
			type: new TupleType(
				elements.map(({ type }) => type),
				fields.map(({ name }) => name),
			),
			column: new ColumnTuple(
				elements.map(({ column }) => column),
				array.length,
			),
		};
	}

	#dictionary(array: ArrowArray, name: string, hint: DataType | undefined): Read | undefined {
		const { nulls, indexes } = array;
		let dictionary = this.#dictionaries.get(array.dictionary!);
		if (!dictionary) {
			dictionary = this.read(array.dictionary!, name, undefined);
			if (!dictionary) return undefined;
			this.#dictionaries.set(array.dictionary!, dictionary);
		}
		const holdsNull = nulls !== undefined || (hint !== undefined && isLowCardinality(hint) && isNullable(hint.nested));
		const { size } = dictionary.column;
		for (let i = 0; i < indexes!.length; i++) {
			const index = indexes![i]!;
			if ((index < 0 || index >= size) && nulls?.[i] !== 1) {
				throw new DbError("INCORRECT_DATA", `Index ${index} in Dictionary column is out of bounds, dictionary size is ${size}`);
			}
		}
		const isPlain = !isNullable(dictionary.type);
		const type = new LowCardinalityType(holdsNull ? makeNullable(dictionary.type) : dictionary.type);
		if (!holdsNull) return { type, column: new ColumnLowCardinality(dictionary.column, Uint32Array.from(indexes!)) };
		// The entry behind the last one stands for null.
		const places = new Int32Array(size + 1);
		for (let i = 0; i < size; i++) places[i] = i;
		places[size] = -1;
		const grown = isPlain ? new ColumnNullable(dictionary.column, new Uint8Array(size)) : dictionary.column;
		const numbers = new Uint32Array(array.length);
		for (let i = 0; i < numbers.length; i++) numbers[i] = nulls?.[i] === 1 ? size : indexes![i]!;
		return { type, column: new ColumnLowCardinality(grown.gather(places), numbers) };
	}

	/** Columns without parts, and without nulls. */
	#plain(array: ArrowArray, name: string, hint: DataType | undefined): Read | undefined {
		const { type, values, nulls } = array;
		const wanted = hint?.id;
		switch (type.id) {
			case "utf8":
			case "binary":
			case "large_utf8":
			case "large_binary":
				return (
					(type.id.startsWith("large") ? undefined : this.#fromTexts(values as ColumnString, hint, nulls)) ?? {
						type: types.string,
						column: values!,
					}
				);
			case "fixed_size_binary": {
				const { width } = type;
				const wide = wanted === undefined || wanted === "decimal256" ? undefined : wideKinds[wanted];
				if (!wide) return { type: new FixedStringType(width), column: values! };
				const [kind, bytes] = wide;
				if (width !== bytes) {
					throw wrongType(
						`Cannot insert data into ${hint!.name} column from fixed size binary, expected data with size ${bytes}, got ${width}`,
					);
				}
				return { type: hint!, column: new ColumnWide(kind, wordsOf((values as ColumnFixedString).chars)) };
			}
			case "bool":
				return { type: types.bool, column: values! };
			case "date32": {
				const { data } = values as ColumnVector;
				for (let i = 0; i < data.length; i++) {
					if ((data[i] as number) <= lastDay) continue;
					throw new DbError(
						"VALUE_IS_OUT_OF_RANGE_OF_DATA_TYPE",
						`Input value ${data[i]} of a column "${name}" is greater than max allowed Date value, which is 65535`,
					);
				}
				return { type: types.date32, column: values! };
			}
			case "date64": {
				const { data } = values as ColumnVector;
				const seconds = new Uint32Array(data.length);
				for (let i = 0; i < data.length; i++) seconds[i] = Number((data[i] as bigint) / 1000n);
				return { type: new DateTimeType(), column: new ColumnVector("u32", seconds) };
			}
			case "timestamp":
				return { type: new DateTime64Type(unitScale[type.unit], type.timeZone || undefined), column: values! };
			case "decimal":
			case "decimal256":
				return { type: new DecimalType(type.precision, type.scale), column: values! };
			case "uint16":
			case "uint32": {
				// Dates are written as these numbers, so that is what they are if a date is wanted.
				const isTime = wanted === "date" || wanted === "date32" || wanted === "datetime" || wanted === "datetime64";
				if (isTime) return { type: type.id === "uint16" ? types.date : new DateTimeType(), column: values! };
				break;
			}
			case "int32":
				if (wanted === "ipv4") {
					const { data } = values as ColumnVector;
					return { type: types.ipv4, column: new ColumnVector("u32", new Uint32Array(data.buffer, data.byteOffset, data.length)) };
				}
				break;
			case "null":
				if (this.#allowsNull) return { type: types.nothing, column: new ColumnNothing(array.length) };
				break;
		}
		const found = numbers[type.id];
		if (found) return { type: found, column: values! };
		if (this.#skips) return undefined;
		throw new DbError(
			"UNKNOWN_TYPE",
			`Unsupported ${this.#format} type '${arrowTypeName(type)}' of an input column '${name}'. If it happens during schema inference and you want to skip columns with unsupported types, you can enable setting input_format_${this.#format.toLowerCase()}_skip_columns_with_unsupported_types_in_schema_inference`,
		);
	}

	/** Reads the bytes of large numbers and addresses, if such are wanted. */
	#fromTexts(values: ColumnString, hint: DataType | undefined, nulls: Uint8Array | undefined): Read | undefined {
		if (hint?.id === "ipv6") {
			const chars = sameWidthChars(values, 16, nulls);
			return typeof chars === "number" ? undefined : { type: types.ipv6, column: new ColumnFixedString(16, chars) };
		}
		const wide = hint && wideKinds[hint.id];
		if (!wide) return undefined;
		const [kind, bytes] = wide;
		const chars = sameWidthChars(values, bytes, nulls);
		if (typeof chars === "number") {
			throw wrongType(`Cannot insert data into ${hint.name} column from binary value, expected data with size ${bytes}, got ${chars}`);
		}
		return { type: hint, column: new ColumnWide(kind, wordsOf(chars)) };
	}
}

/** An array of a type without rows. */
export function emptyArray(type: ArrowArray["type"]): ArrowArray {
	const vector = (kind: VectorKind): ArrowArray => ({ type, length: 0, values: ColumnVector.of(kind, []) });
	switch (type.id) {
		case "list":
		case "large_list":
		case "map":
			return { type, length: 0, offsets: new Uint32Array(1), children: [emptyArray(type.item.type)] };
		case "struct":
			return { type, length: 0, children: type.fields.map((field) => emptyArray(field.type)) };
		case "dictionary":
			return { type, length: 0, indexes: new Uint32Array(0), dictionary: emptyArray(type.value) };
		case "utf8":
		case "binary":
		case "large_utf8":
		case "large_binary":
			return { type, length: 0, values: ColumnString.of([]) };
		case "fixed_size_binary":
			return { type, length: 0, values: new ColumnFixedString(type.width, new Uint8Array(0)) };
		case "decimal":
		case "decimal256":
			return { type, length: 0, values: new DecimalType(type.precision, type.scale).createColumn() };
		case "bool":
			return vector("u8");
		case "date32":
			return vector("i32");
		case "date64":
		case "timestamp":
			return vector("i64");
		default: {
			const found = numbers[type.id];
			return found ? { type, length: 0, values: found.createColumn() } : { type, length: 0 };
		}
	}
}

/** The columns that a file has, for `DESCRIBE` and for tables made without a structure. */
export function headerFromArrow(
	fields: readonly ArrowField[],
	format: string,
	skipsUnsupported: boolean,
	settings: FormatSettings,
): Header {
	const header: NameAndType[] = [];
	for (const { name, type } of fields) {
		const read = new ArrowReader(format, skipsUnsupported, false).read(emptyArray(type), name, undefined);
		if (!read) continue;
		header.push({ name, type: settings.schemaInferenceMakeColumnsNullable ? nullableEverywhere(read.type, settings) : read.type });
	}
	return header;
}

/** `a.b.c` in `a` and `b.c`; the second is empty if there is no point inside of the name. */
export function splitName(name: string): [table: string, rest: string] {
	const point = name.indexOf(".");
	return point <= 0 || point + 1 === name.length ? [name, ""] : [name.slice(0, point), name.slice(point + 1)];
}

/** Turns the letters A to Z to small ones. */
export const lower = (text: string): string => text.replace(/[A-Z]+/g, (letters) => letters.toLowerCase());

/** Finds `b.c` in a tuple or in an array of tuples. Each step gives the elements of an array as an array. */
function findPart({ type, column }: Read, path: string, ignoresCase: boolean): Read | undefined {
	const [first, rest] = splitName(path);
	const nested = isArray(type) ? type.nested : type;
	if (!isTuple(nested) || !nested.hasNames) return undefined;
	const wanted = ignoresCase ? lower(first) : first;
	const place = nested.names.findIndex((name) => (ignoresCase ? lower(name) : name) === wanted);
	if (place < 0) return undefined;
	const list = isArray(type) ? (column as ColumnArray) : undefined;
	const values = ((list?.data ?? column) as ColumnTuple).elements[place]!;
	const element = nested.elements[place]!;
	const found: Read = list
		? { type: new ArrayType(element), column: new ColumnArray(list.offsets, values) }
		: { type: element, column: values };
	return rest === "" ? found : findPart(found, rest, ignoresCase);
}

/** The type `nested(…)` of the columns `table.…` of a header. */
function nestedTypeOf(header: Header, table: string): DataType | undefined {
	const columns = header.filter(({ name }) => name.startsWith(`${table}.`));
	const parts = columns.filter(({ type }) => isArray(type));
	const other = columns.find(({ type }) => !isArray(type));
	if (other) return other.type;
	return new ArrayType(
		new TupleType(
			parts.map(({ type }) => (type as ArrayType).nested),
			parts.map(({ name }) => splitName(name)[1]),
		),
	);
}

/** Rows that had null get the default value. */
function withDefaults(read: Read, header: DataType, column: number, missing: MissingValues | undefined): Read {
	const holdsNull = (type: DataType): boolean => isNullable(type) || (isLowCardinality(type) && isNullable(type.nested));
	if (!holdsNull(read.type) || holdsNull(header)) return read;
	const { size } = read.column;
	const rows = new Int32Array(size);
	let hasNulls = false;
	for (let i = 0; i < size; i++) {
		if (read.column.isNullAt(i)) {
			missing?.add(column, i);
			rows[i] = -1;
			hasNulls = true;
		} else rows[i] = i;
	}
	if (isNullable(read.type)) {
		const { nested } = read.column as ColumnNullable;
		return { type: read.type.nested, column: hasNulls ? nested.gather(rows) : nested };
	}
	const { dictionary, indexes } = read.column as ColumnLowCardinality;
	const { nested, nulls } = dictionary as ColumnNullable;
	const places = new Int32Array(nested.size);
	for (let i = 0; i < places.length; i++) places[i] = nulls[i] === 1 ? -1 : i;
	return {
		type: new LowCardinalityType(removeNullable((read.type as LowCardinalityType).nested)),
		column: new ColumnLowCardinality(nested.gather(places), indexes),
	};
}

/** Fits the arrays of a file to the columns of a query. */
export class ArrowConverter {
	readonly #header: Header;
	readonly #options: FromArrowOptions;
	readonly #reader: ArrowReader;

	constructor(header: Header, options: FromArrowOptions) {
		this.#header = header;
		this.#options = options;
		this.#reader = new ArrowReader(options.format, false, true, options.cast);
	}

	convert({ rows, fields, array: arrayOf }: ArrowBatch, missing: MissingValues | undefined): Column[] {
		const { ignoresCase, allowsMissing, nullIsDefault } = this.#options;
		const known = (name: string): string => (ignoresCase ? lower(name) : name);
		const byName = new Map<string, number>();
		const names = new Set<string>();
		for (const [i, { name }] of fields.entries()) {
			if (names.has(name)) throw new DbError("DUPLICATE_COLUMN", `Column '${name}' is duplicated`);
			names.add(name);
			byName.set(known(name), i);
		}
		const tables = new Map<string, Read>();
		return this.#header.map(({ name, type }, i) => {
			let read: Read | undefined;
			const place = byName.get(known(name));
			if (place !== undefined) read = this.#reader.read(arrayOf(place), name, type);
			else {
				const [table] = splitName(name);
				const parts = byName.get(known(table));
				if (parts !== undefined) {
					let whole = tables.get(known(table));
					if (!whole) {
						whole = this.#reader.read(arrayOf(parts), table, nestedTypeOf(this.#header, table))!;
						tables.set(known(table), whole);
					}
					read = findPart(whole, name.slice(table.length + 1), ignoresCase);
				}
			}
			if (!read) {
				if (!allowsMissing) throw new DbError("THERE_IS_NO_COLUMN", `Column '${name}' is not presented in input data.`);
				missing?.addRows(i, rows);
				return type.defaults(rows);
			}
			if (nullIsDefault) read = withDefaults(read, type, i, missing);
			return this.#fit(read, name, type);
		});
	}

	#fit(read: Read, name: string, type: DataType): Column {
		if (read.type.equals(type)) return read.column;
		const { cast } = this.#options;
		if (!cast) throw new DbError("TYPE_MISMATCH", `Cannot convert ${read.type.name} to ${type.name}`);
		try {
			return cast(read.column, read.type, type);
		} catch (error) {
			if (error instanceof DbError)
				error.addMessage(`while converting column \`${name}\` from type ${read.type.name} to type ${type.name}`);
			throw error;
		}
	}
}
