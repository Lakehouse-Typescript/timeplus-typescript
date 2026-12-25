import type { ArrayBuilder, ColumnBuilder } from "../../columns/index.ts";
import {
	FixedStringBuilder,
	type LowCardinalityBuilder,
	type MapBuilder,
	type NullableBuilder,
	StringBuilder,
	type TupleBuilder,
	VectorBuilder,
	WideBuilder,
} from "../../columns/index.ts";
import { stringToBytes } from "../../common/bstr.ts";
import { ByteReader } from "../../common/bytes.ts";
import { DbError } from "../../common/errors.ts";
import { type FormatSettings, getSerialization } from "../../serialization/index.ts";
import { enumValue } from "../../serialization/simple.ts";
import {
	type DataType,
	isArray,
	isDateTime64,
	isDecimal,
	isEnum,
	isLowCardinality,
	isMap,
	isNullable,
	isTuple,
	type TypeId,
} from "../../types/index.ts";
import type { AvroDecoder } from "./decoder.ts";
import { type AvroNode, nodeToJson, nullBranch, resolved } from "./schema.ts";

/** Reads one value into a builder. False means that there was a null, and the value should be the default one. */
export type ReadValue = () => boolean;

export interface ValueOptions {
	readonly decoder: AvroDecoder;
	readonly nullIsDefault: boolean;
	readonly settings: FormatSettings;
}

/** Types that Proton keeps as plain numbers. */
const numberTypes: ReadonlySet<TypeId> = new Set<TypeId>([
	...([
		"bool",
		"uint8",
		"uint16",
		"uint32",
		"uint64",
		"uint128",
		"uint256",
		"int8",
		"int16",
		"int32",
		"int64",
		"int128",
		"int256",
	] as const),
	...(["float32", "float64", "decimal32", "decimal64", "decimal128", "decimal256", "date", "date32", "datetime", "datetime64"] as const),
	...(["enum8", "enum16", "ipv4", "interval"] as const),
]);
/** Those of them that Avro's numbers do not fit; this shows only when there is a value. */
const strangeNumbers: ReadonlySet<TypeId> = new Set<TypeId>([
	...(["uint128", "uint256", "int128", "int256", "decimal128", "decimal256", "enum8", "enum16", "interval"] as const),
]);

/** Takes numbers and gives them the type of the column, as C++ does it. */
interface NumberSink {
	/** Takes a whole number of 64 bits. */
	words(low: number, high: number): void;
	float(value: number): void;
}

function strangeNumber(): never {
	throw new DbError("ILLEGAL_COLUMN", "Type is not compatible with Avro");
}

/** A long as the nearest float of 32 bits. */
function wordsToFloat(low: number, high: number): number {
	// What is lost in a double must not decide how the float is rounded.
	const kept = high >= -0x200000 && high < 0x200000 ? low : (low & ~0x7ff) | ((low & 0x7ff) === 0 ? 0 : 0x800);
	return high * 4294967296 + (kept >>> 0);
}

function numberSink({ id }: DataType, output: ColumnBuilder): NumberSink {
	if (strangeNumbers.has(id) || !(output instanceof VectorBuilder)) return { words: strangeNumber, float: strangeNumber };
	const { kind } = output;
	switch (kind) {
		case "f32":
		case "f64":
			return {
				words: (low, high) => output.append(kind === "f32" ? wordsToFloat(low, high) : high * 4294967296 + (low >>> 0)),
				float: (value) => output.append(value),
			};
		case "i64":
		case "u64": {
			const limit = kind === "i64" ? 2 ** 63 : 2 ** 64;
			return {
				words: (low, high) => output.appendWords(low, high),
				float: (value) => {
					const whole = Math.trunc(value);
					if (whole >= -(2 ** 63) && whole < limit) output.appendWords(whole, Math.floor(whole / 4294967296));
					else output.appendWords(0, -0x80000000);
				},
			};
		}
		default: {
			// Processors turn floats into integers of 32 or 64 bits first.
			const limit = kind === "u32" ? 2 ** 63 : 2 ** 31;
			return {
				words: (low) => output.append(low),
				float: (value) => {
					const whole = Math.trunc(value);
					output.append(whole >= -limit && whole < limit ? whole : kind === "u32" ? 0 : -0x80000000);
				},
			};
		}
	}
}

/** The bytes of a value of a fixed size, for the types that can be read from the type `fixed`. */
const fixedSizes: Readonly<Partial<Record<TypeId, number>>> = { ipv6: 16, int128: 16, uint128: 16, int256: 32, uint256: 32 };

/** Appends a number given by its bytes, the lowest or the highest first. */
function appendWide(output: WideBuilder, bytes: Uint8Array, start: number, isBigEndian: boolean): void {
	const size = output.words * 8;
	output.appendDefault();
	const { data } = output;
	const target = new Uint8Array(data.buffer, data.byteOffset + (output.size - 1) * size, size);
	for (let i = 0; i < size; i++) target[i] = bytes[start + (isBigEndian ? size - 1 - i : i)]!;
}

/** Decimals stand in texts or bytes, the highest byte first. */
function decimalReader(node: AvroNode, type: DataType, output: ColumnBuilder, decoder: AvroDecoder): ReadValue {
	const [precision, scale] = isDecimal(type) ? [type.precision, type.scale] : [18, isDateTime64(type) ? type.scale : 0];
	const logical = node.logical?.name === "decimal" ? node.logical : { precision: 0, scale: 0 };
	if (scale !== logical.scale || precision !== logical.precision) {
		throw new DbError(
			"BAD_ARGUMENTS",
			`Cannot insert Avro decimal with scale ${logical.scale} and precision ${logical.precision} to ClickHouse type ${type.name} with scale ${scale} and precision ${precision}`,
		);
	}
	const size = output instanceof WideBuilder ? output.words * 8 : type.id === "decimal32" ? 4 : 8;
	return () => {
		let at = decoder.text();
		const got = decoder.position - at;
		if (got !== size) {
			throw new DbError("CANNOT_PARSE_UUID", `Cannot parse type ${type.name}, expected binary data with size ${size}, got ${got}`);
		}
		const { bytes } = decoder;
		const word = (): number => (bytes[at++]! << 24) | (bytes[at++]! << 16) | (bytes[at++]! << 8) | bytes[at++]!;
		if (output instanceof WideBuilder) appendWide(output, bytes, at, true);
		else {
			const first = word();
			if (size === 4) (output as VectorBuilder).append(first);
			else (output as VectorBuilder).appendWords(word(), first);
		}
		return true;
	};
}

/** Reads the parts of an array or a map. What there is of a row that goes wrong is taken back. */
function readItems(decoder: AvroDecoder, items: ColumnBuilder, readItem: () => void, commit: () => void): boolean {
	const { size } = items;
	try {
		for (let count = decoder.items(); count !== 0; count = decoder.items()) for (let i = 0; i < count; i++) readItem();
	} catch (error) {
		dropBehind(items, size);
		throw error;
	}
	commit();
	return true;
}

/** Takes back what stands behind the first `size` rows, also where a tuple has not all of its parts yet. */
export function dropBehind(builder: ColumnBuilder, size: number): void {
	const elements = (builder as Partial<TupleBuilder>).elements;
	if (elements) for (const element of elements) dropBehind(element, size);
	else if (builder.size > size) builder.pop(builder.size - size);
	if (elements) (builder as TupleBuilder).size = size;
}

/** Text of another column type than string, such as the keys of maps. */
function textReader(type: DataType, output: ColumnBuilder, { decoder, settings }: ValueOptions): ReadValue {
	const serialization = getSerialization(type);
	return () => {
		const start = decoder.text();
		serialization.readText("plain", new ByteReader(decoder.bytes, start, decoder.position), output, settings);
		return true;
	};
}

function stringReader(output: ColumnBuilder, next: () => number, decoder: AvroDecoder): ReadValue {
	const strings = output as StringBuilder | FixedStringBuilder;
	const width = strings instanceof FixedStringBuilder ? strings.width : Number.POSITIVE_INFINITY;
	return () => {
		const start = next();
		if (decoder.position - start > width) throw new DbError("TOO_LARGE_STRING_SIZE", "Too large string for FixedString column");
		strings.appendBytes(decoder.bytes, start, decoder.position);
		return true;
	};
}

const uuidDigits = (at: number, bytes: Uint8Array): number => {
	const digit = (code: number): number => {
		const letter = code | 32;
		return code >= 48 && code <= 57 ? code - 48 : letter >= 97 && letter <= 102 ? letter - 87 : 255;
	};
	return (digit(bytes[at]!) * 16 + digit(bytes[at + 1]!)) & 255;
};
/** Where the digits of a uuid stand, by the bytes that it has in memory. */
const uuidPlaces = [16, 14, 11, 9, 6, 4, 2, 0, 34, 32, 30, 28, 26, 24, 21, 19];

function uuidReader(output: WideBuilder, decoder: AvroDecoder): ReadValue {
	const uuid = new Uint8Array(16);
	return () => {
		const start = decoder.text();
		const { bytes, position } = decoder;
		if (position - start !== 36) {
			throw new DbError("CANNOT_PARSE_UUID", `Cannot parse uuid ${String.fromCharCode(...bytes.subarray(start, position))}`);
		}
		for (let i = 0; i < 16; i++) uuid[i] = uuidDigits(start + uuidPlaces[i]!, bytes);
		appendWide(output, uuid, 0, false);
		return true;
	};
}

/** Makes what reads values of an Avro type into a builder of a column type; throws if the types do not fit. */
export function valueReader(node: AvroNode, type: DataType, output: ColumnBuilder, options: ValueOptions): ReadValue {
	if (isLowCardinality(type)) {
		const value = type.nested.builder(1);
		const read = valueReader(node, type.nested, value, options);
		return () => {
			const isThere = read();
			(output as LowCardinalityBuilder).appendPlain(value.finish(), 0);
			return isThere;
		};
	}
	const read = directReader(node, type, output, options);
	if (read) return read;
	if (isNullable(type)) {
		const nullable = output as NullableBuilder;
		const readNested = valueReader(node, type.nested, nullable.nested, options);
		return () => {
			readNested();
			nullable.commit(false);
			return true;
		};
	}
	throw new DbError("ILLEGAL_COLUMN", `Type ${type.name} is not compatible with Avro ${node.type}:\n${nodeToJson(node)}`);
}

function directReader(node: AvroNode, type: DataType, output: ColumnBuilder, options: ValueOptions): ReadValue | undefined {
	const { decoder, nullIsDefault } = options;
	const { leaves, names } = node;
	switch (node.type) {
		case "string":
		case "bytes":
			if (type.id === "uuid") return uuidReader(output as WideBuilder, decoder);
			if (type.id === "string" || type.id === "fixed_string") return stringReader(output, () => decoder.text(), decoder);
			return isDecimal(type) || isDateTime64(type) ? decimalReader(node, type, output, decoder) : undefined;
		case "int":
		case "long":
		case "boolean":
		case "float":
		case "double": {
			if (!numberTypes.has(type.id)) return undefined;
			const sink = numberSink(type, output);
			const reads: Record<typeof node.type, () => void> = {
				int: () => {
					decoder.int();
					sink.words(decoder.low, decoder.high);
				},
				long: () => {
					decoder.long();
					sink.words(decoder.low, decoder.high);
				},
				boolean: () => sink.words(decoder.bool() ? 1 : 0, 0),
				float: () => sink.float(decoder.float()),
				double: () => sink.float(decoder.double()),
			};
			const read = reads[node.type];
			return () => {
				read();
				return true;
			};
		}
		case "array": {
			if (!isArray(type)) return undefined;
			const array = output as ArrayBuilder;
			const read = valueReader(leaves[0]!, type.nested, array.data, options);
			return () => readItems(decoder, array.data, read, () => array.commit());
		}
		case "union":
			return unionReader(node, type, output, options);
		case "null":
			if (isNullable(type) || nullIsDefault) {
				return () => {
					output.appendDefault();
					return isNullable(type);
				};
			}
			throw new DbError(
				"BAD_ARGUMENTS",
				`Cannot insert Avro Null into non-nullable type ${type.name}. To use default value on NULL, enable setting input_format_null_as_default`,
			);
		case "enum": {
			if (type.id !== "string" && !isEnum(type)) return undefined;
			const symbols = isEnum(type) ? names.map((name) => enumValue(type, name)) : names.map(stringToBytes);
			return () => {
				const symbol = symbols[decoder.index()];
				if (symbol === undefined) throw new DbError("INCORRECT_DATA", "Enum index out of boundary");
				if (output instanceof StringBuilder) output.appendBytes(symbol as Uint8Array);
				else output.append(symbol as number);
				return true;
			};
		}
		case "fixed": {
			const { size } = node;
			if (type.id === "string" || (type.id === "fixed_string" && (output as FixedStringBuilder).width === size)) {
				return stringReader(output, () => decoder.fixed(size), decoder);
			}
			if (fixedSizes[type.id] !== size) return undefined;
			return () => {
				const start = decoder.fixed(size);
				if (output instanceof WideBuilder) appendWide(output, decoder.bytes, start, false);
				else (output as FixedStringBuilder).appendBytes(decoder.bytes, start, start + size);
				return true;
			};
		}
		case "symbolic":
			return valueReader(resolved(node), type, output, options);
		case "record": {
			if (!isTuple(type)) return undefined;
			const { elements } = type;
			if (leaves.length !== elements.length) {
				throw new DbError(
					"INCORRECT_DATA",
					`The number of leaves (${leaves.length}) in record doesn't match the number of elements (${elements.length}) in tuple`,
				);
			}
			const tuple = output as TupleBuilder;
			const reads = leaves.map((leaf, i) => {
				const place = type.names.indexOf(names[i]!);
				if (place < 0) throw new DbError("NOT_FOUND_COLUMN_IN_BLOCK", `the tuple doesn't have element with name '${names[i]}'`);
				return valueReader(leaf, elements[place]!, tuple.elements[place]!, options);
			});
			return () => {
				const { size } = tuple;
				try {
					for (const read of reads) read();
				} catch (error) {
					dropBehind(tuple, size);
					throw error;
				}
				tuple.commit();
				return true;
			};
		}
		case "map": {
			if (!isMap(type)) return undefined;
			const { nested } = output as MapBuilder;
			const pairs = nested.data as TupleBuilder;
			const [keys, values] = pairs.elements as [ColumnBuilder, ColumnBuilder];
			const readKey = textReader(type.key, keys, options);
			const readItem = valueReader(leaves[1]!, type.value, values, options);
			return () =>
				readItems(
					decoder,
					pairs,
					() => {
						readKey();
						readItem();
						pairs.commit();
					},
					() => nested.commit(),
				);
		}
	}
}

/** Unions fit columns only if they are a null or one other type. */
function unionReader(node: AvroNode, type: DataType, output: ColumnBuilder, options: ValueOptions): ReadValue | undefined {
	const { decoder, nullIsDefault } = options;
	const nullAt = nullBranch(node);
	if (nullAt === undefined) return undefined;
	const other = 1 - nullAt;
	const branch = node.leaves[other]!;
	if (isNullable(type)) {
		const nullable = output as NullableBuilder;
		const read = valueReader(branch, type.nested, nullable.nested, options);
		return () => {
			if (decoder.index() !== other) nullable.appendDefault();
			else {
				read();
				nullable.commit(false);
			}
			return true;
		};
	}
	if (nullIsDefault) {
		const read = valueReader(branch, type, output, options);
		return () => {
			if (decoder.index() === other) {
				read();
				return true;
			}
			output.appendDefault();
			return false;
		};
	}
	throw new DbError(
		"BAD_ARGUMENTS",
		`Cannot insert Avro Union(Null, ${branch.type}) into non-nullable type ${type.name}. To use default value on NULL, enable setting input_format_null_as_default`,
	);
}

/** Makes what goes over values without reading them. `named` has the types that were seen, which can stand in themselves. */
export function valueSkipper(node: AvroNode, decoder: AvroDecoder, named: Map<string, { skip: () => void }>): () => void {
	const { leaves } = node;
	switch (node.type) {
		case "string":
		case "bytes":
			return () => decoder.skipText();
		case "int":
			return () => void decoder.int();
		case "long":
		case "enum":
			return () => decoder.long();
		case "float":
			return () => void decoder.float();
		case "double":
			return () => void decoder.double();
		case "boolean":
			return () => void decoder.bool();
		case "null":
			return () => {};
		case "fixed":
			return () => decoder.skipFixed(node.size);
		case "array":
		case "map": {
			const skipItem = valueSkipper(leaves.at(-1)!, decoder, named);
			const isMap = node.type === "map";
			return () => {
				for (let count = decoder.items(); count !== 0; count = decoder.items()) {
					for (let i = 0; i < count; i++) {
						if (isMap) decoder.skipText();
						skipItem();
					}
				}
			};
		}
		case "union": {
			const skippers = leaves.map((leaf) => valueSkipper(leaf, decoder, named));
			return () => {
				const skip = skippers[decoder.index()];
				if (!skip) throw new DbError("INCORRECT_DATA", "Union index out of boundary");
				skip();
			};
		}
		case "record": {
			const skippers = leaves.map((leaf) => valueSkipper(leaf, decoder, named));
			return () => {
				for (const skip of skippers) skip();
			};
		}
		case "symbolic": {
			const name = node.name!.full;
			let found = named.get(name);
			if (!found) {
				found = { skip: () => {} };
				named.set(name, found);
				found.skip = valueSkipper(resolved(node), decoder, named);
			}
			const target = found;
			return () => target.skip();
		}
	}
}
