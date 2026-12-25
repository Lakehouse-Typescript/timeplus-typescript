import {
	type ArrayBuilder,
	type Column,
	type ColumnBuilder,
	type FixedStringBuilder,
	type LowCardinalityBuilder,
	type MapBuilder,
	NullableBuilder,
	type StringBuilder,
	type TupleBuilder,
	type VectorBuilder,
} from "../../columns/index.ts";
import { type ByteString, bytesToString, stringToBytes } from "../../common/bstr.ts";
import { ByteReader, ByteWriter } from "../../common/bytes.ts";
import { TimeZone } from "../../common/calendar.ts";
import { readDateText, readDateTime64Text, readDateTimeText } from "../../common/date-text.ts";
import { DbError } from "../../common/errors.ts";
import { toScaled } from "../../functions/core/convert-numbers.ts";
import { type FormatSettings, getSerialization } from "../../serialization/index.ts";
import { appendWhole } from "../../serialization/number.ts";
import { readIpv4, readUuid } from "../../serialization/quoted.ts";
import { readDecimal, readFloat, readInteger } from "../../serialization/read-number.ts";
import { enumValue } from "../../serialization/simple.ts";
import { writeInteger64 } from "../../serialization/write-text.ts";
import {
	type DataType,
	type DateTime64Type,
	type DateTimeType,
	DecimalType,
	type EnumType,
	type FixedStringType,
	getServerTimeZone,
	isArray,
	isDecimal,
	isEnum,
	type TupleType,
	types,
} from "../../types/index.ts";
import { splitName } from "../arrow/from-arrow.ts";
import type { ProtobufDecoder } from "./decoder.ts";
import type { ProtoField } from "./descriptors.ts";
import {
	cellText,
	converter,
	fieldKinds,
	isFloatKind,
	isSigned,
	kindName,
	type NumberCell,
	type NumberKind,
	readKinds,
	storer,
	wordsToNumber,
} from "./numbers.ts";
import { castTypeName, isText, type MessagePlan, missingColumns, pairsOfEnums, type ValuePlan } from "./plan.ts";

/** Reads fields of messages into columns. */

/** Reads values of one place in a message. Rows count from 0 within the builder; only the last one can be read again. */
export interface ValueReader {
	/** Reads a value. For lists it is one more element, and messages in a field that comes again are read into the ones before. */
	read(row: number): void;
	/** Appends what a row has without the field, if it is not there yet. */
	addDefault(row: number): void;
}

/** Where the values of a field come from: a message, or the default in the schema. */
interface FieldSource {
	/** The numbers of the field. */
	readonly kind: NumberKind;
	readonly cell: NumberCell & { readonly bytes: Uint8Array; readonly position: number };
	/** Puts the next number into the cell. */
	load(): void;
	/** Gives the place where the next text begins; it ends at `position`. */
	text(): number;
}

function sourceOf({ kind }: ProtoField, decoder: ProtobufDecoder): FieldSource {
	const loads: Readonly<Partial<Record<typeof kind, () => void>>> = {
		sint32: () => decoder.zigZag(),
		sint64: () => decoder.zigZag(),
		fixed32: () => decoder.fixed32(),
		sfixed32: () => decoder.signedFixed32(),
		fixed64: () => decoder.fixed64(),
		sfixed64: () => decoder.fixed64(),
		float: () => {
			decoder.value = decoder.float();
		},
		double: () => {
			decoder.value = decoder.double();
		},
	};
	return { kind: readKinds[kind] ?? "u64", cell: decoder, load: loads[kind] ?? (() => decoder.integer()), text: () => decoder.text() };
}

/** Gives the default of a field as if it had been read. */
function defaultSource(field: ProtoField): FieldSource {
	const { defaultValue } = field;
	const kind = fieldKinds[field.kind] ?? "u64";
	const text: Uint8Array = isText(field) ? stringToBytes(String(defaultValue)) : new Uint8Array(0);
	const cell = { low: 0, high: 0, value: 0, bytes: text, position: text.length };
	if (field.enum) cell.low = field.enum.values.find(({ name }) => name === defaultValue)!.number;
	else if (isFloatKind(kind)) cell.value = Number(defaultValue);
	else if (!isText(field)) {
		const whole = BigInt(defaultValue);
		cell.low = Number(BigInt.asIntN(32, whole));
		cell.high = Number(BigInt.asIntN(32, whole >> 32n));
	}
	if (field.enum) cell.high = cell.low >> 31;
	return { kind, cell, load: () => {}, text: () => 0 };
}

type SimplePlan = Extract<ValuePlan, { kind: "value" }>;

const badCast = ({ column, field }: SimplePlan, value: string, from: string, to: string): DbError =>
	new DbError(
		"PROTOBUF_BAD_CAST",
		`Could not convert value '${value}' from type ${from} to type ${to} while reading field '${field.name}' for inserting into column '${column}'`,
	);

/** Makes what appends the next value of a source to a column. */
function valueReader(plan: SimplePlan, output: ColumnBuilder, source: FieldSource, settings: FormatSettings): () => void {
	const { type, field } = plan;
	const { cell } = source;
	let reader = new ByteReader(cell.bytes);
	const text = (): ByteReader => {
		const start = source.text();
		if (reader.bytes !== cell.bytes) reader = new ByteReader(cell.bytes);
		reader.position = start;
		reader.end = cell.position;
		return reader;
	};
	const load = field.kind === "bool" ? boolLoader(plan, source) : source.load;
	if (isEnum(type) && (isText(field) || field.enum)) return enumReader(plan, type, output as VectorBuilder, source);
	if (isEnum(type)) {
		const append = numberReader(plan, output, source, load);
		return () => {
			append();
			type.nameOf((output as VectorBuilder).data[(output as VectorBuilder).size - 1] as number);
		};
	}
	switch (type.id) {
		case "string":
			return stringReader(plan, output as StringBuilder, source, load);
		case "fixed_string": {
			const { width } = type as FixedStringType;
			const tooLarge = (): never => {
				throw new DbError("TOO_LARGE_STRING_SIZE", `Too large value for fixed_string(${width})`);
			};
			return stringReader(plan, output as FixedStringBuilder, source, load, width, tooLarge);
		}
		case "decimal32":
		case "decimal64":
		case "decimal128":
		case "decimal256":
		case "datetime64":
			return isText(field) ? scaledTextReader(type as DecimalType, output, text) : scaledReader(type as DecimalType, output, source, load);
		case "date":
			if (isText(field)) return () => output.append(readDateText(text()));
			break;
		case "datetime":
			if (isText(field)) {
				const zone = TimeZone.get((type as DateTimeType).timeZone);
				return () => output.append(Math.max(readDateTimeText(text(), zone), 0));
			}
			break;
		case "ipv4":
			if (isText(field)) {
				return () => {
					const address = readIpv4(text());
					if (address === undefined) {
						throw new DbError("CANNOT_PARSE_IPV4", `Cannot parse IPv4 ${bytesToString(reader.bytes, reader.position, reader.end)}`);
					}
					output.append(address);
				};
			}
			break;
		case "uuid":
			return () => output.append(readUuid(text(), true)!);
		case "ipv6":
			return () => {
				const start = source.text();
				const size = cell.position - start;
				if (size !== 16) {
					throw new DbError(
						"PROTOBUF_BAD_CAST",
						`Could not convert bytes field ${field.fullName} to IPv6 for inserting into column ${plan.column} - field size ${size} is not equal to IPv6 size 16`,
					);
				}
				(output as FixedStringBuilder).appendBytes(cell.bytes, start, cell.position);
			};
		case "aggregate_function": {
			const serialization = getSerialization(type);
			return () => {
				const { bytes, position, end } = text();
				serialization.readBinary(new ByteReader(bytes.slice(position, end)), output, settings);
			};
		}
	}
	return isText(field) ? numberTextReader(plan, output, text) : numberReader(plan, output, source, load);
}

/** Fields of the type `bool` may have only 0 and 1. */
function boolLoader(plan: SimplePlan, { cell, kind, load }: FieldSource): () => void {
	const { type } = plan;
	return () => {
		load();
		if (cell.high !== 0 || cell.low >>> 0 > 1) throw badCast(plan, cellText(cell, kind), "bool", castTypeName(type));
	};
}

function numberReader(plan: SimplePlan, output: ColumnBuilder, { cell, kind }: FieldSource, load: () => void): () => void {
	const to = (output as VectorBuilder).kind as NumberKind;
	// Addresses take the lower bits of any number.
	const convert = plan.type.id === "ipv4" ? addressConverter(cell, kind) : converter(cell, kind, to);
	const store = storer(cell, output, kind);
	if (!convert) {
		return () => {
			load();
			store();
		};
	}
	return () => {
		load();
		if (!convert()) throw badCast(plan, cellText(cell, kind), kindName(kind), castTypeName(plan.type));
		store();
	};
}

function addressConverter(cell: NumberCell, kind: NumberKind): (() => boolean) | undefined {
	const convert = isFloatKind(kind) ? converter(cell, kind, "i64") : undefined;
	return (
		convert &&
		(() => {
			if (!convert()) cell.low = 0;
			return true;
		})
	);
}

/** Takes the number at the start of a text, and nothing else is an error than that there is none. */
function numberTextReader(plan: SimplePlan, output: ColumnBuilder, text: () => ByteReader): () => void {
	const { kind } = output as VectorBuilder;
	return () => {
		const input = text();
		const { bytes, position, end } = input;
		try {
			if (kind === "f32" || kind === "f64") output.append(readFloat(input, kind === "f32", true)!);
			else appendWhole(output, readInteger(input, isSigned(kind), true)!, kind);
		} catch (error) {
			if (!(error instanceof DbError)) throw error;
			throw badCast(plan, bytesToString(bytes, position, end), "string", castTypeName(plan.type));
		}
	};
}

function stringReader(
	plan: SimplePlan,
	output: StringBuilder | FixedStringBuilder,
	source: FieldSource,
	load: () => void,
	width = Number.POSITIVE_INFINITY,
	tooLarge?: () => never,
): () => void {
	const { field } = plan;
	const { cell, kind } = source;
	const put = (bytes: Uint8Array, start: number, end: number): void => {
		if (end - start > width) tooLarge!();
		output.appendBytes(bytes, start, end);
	};
	if (isText(field)) {
		return () => {
			const start = source.text();
			put(cell.bytes, start, cell.position);
		};
	}
	if (field.enum) {
		const names = new Map(field.enum.values.toReversed().map(({ number, name }) => [number, stringToBytes(name)]));
		return () => {
			load();
			const name = names.get(cell.low);
			if (!name) throw badCast(plan, String(cell.low), "enum", "String");
			put(name, 0, name.length);
		};
	}
	if (field.kind === "bool") {
		const words = [stringToBytes("false"), stringToBytes("true")];
		return () => {
			load();
			const word = words[cell.low]!;
			put(word, 0, word.length);
		};
	}
	const digits = new ByteWriter(32);
	return () => {
		load();
		digits.clear();
		if (isFloatKind(kind)) digits.text(cellText(cell, kind));
		else writeInteger64(digits, cell.low, cell.high, isSigned(kind));
		put(digits.bytes, 0, digits.length);
	};
}

/** Enums of columns and those of fields belong together by their names. */
function enumReader(plan: SimplePlan, type: EnumType, output: VectorBuilder, source: FieldSource): () => void {
	const { field } = plan;
	const { cell } = source;
	if (isText(field)) {
		return () => {
			const start = source.text();
			output.append(enumValue(type, bytesToString(cell.bytes, start, cell.position)));
		};
	}
	const numbers = new Map(
		pairsOfEnums(type, field)
			.toReversed()
			.map(([column, value]) => [value, column]),
	);
	const shift = type.id === "enum8" ? 24 : 16;
	return () => {
		source.load();
		// Numbers that the column has no room for are cut first.
		const number = (cell.low << shift) >> shift;
		const value = numbers.get(number);
		if (value === undefined) throw badCast(plan, String(number), "enum", type.name);
		output.append(value);
	};
}

const sourceTypes: Readonly<Partial<Record<NumberKind, DataType>>> = {
	i32: types.int32,
	u32: types.uint32,
	i64: types.int64,
	u64: types.uint64,
	f32: types.float32,
	f64: types.float64,
};

/** Numbers into decimals and `datetime64`. */
function scaledReader(type: DecimalType | DateTime64Type, output: ColumnBuilder, source: FieldSource, load: () => void): () => void {
	const { cell, kind } = source;
	const factor = 10 ** type.scale;
	const isSingle = kind === "f32";
	const signed = isSigned(kind);
	const isFloat = isFloatKind(kind);
	const most = type.kind === "i32" ? 2147483646 : type.kind === "i64" ? Number.MAX_SAFE_INTEGER : 0;
	const from = sourceTypes[kind]!;
	const to = DecimalType.widest(isDecimal(type) ? type.id : "decimal64", type.scale);
	const single = from.builder(1) as VectorBuilder;
	const store = storer(cell, single, kind);
	return () => {
		load();
		const value = isFloat ? cell.value : wordsToNumber(cell.low, cell.high, signed);
		const scaled = isSingle ? Math.fround(value * factor) : value * factor;
		if (scaled <= most && scaled >= -most && most > 0) {
			(output as VectorBuilder).appendInteger(Math.trunc(scaled));
			return;
		}
		store();
		output.appendFrom(toScaled(single.finish(), from, to, 1), 0);
	};
}

function scaledTextReader(type: DecimalType | DateTime64Type, output: ColumnBuilder, text: () => ByteReader): () => void {
	if (isDecimal(type)) return () => appendWhole(output, readDecimal(text(), type.precision, type.scale, true)!, type.kind);
	const zone = TimeZone.get(getServerTimeZone());
	return () => output.append(readDateTime64Text(text(), type.scale, zone));
}

/** Makes readers for the parts of a plan. */
export class ReaderMaker {
	readonly #decoder: ProtobufDecoder;
	readonly #settings: FormatSettings;

	constructor(decoder: ProtobufDecoder, settings: FormatSettings) {
		this.#decoder = decoder;
		this.#settings = settings;
	}

	value(plan: ValuePlan, outputs: readonly ColumnBuilder[]): ValueReader {
		const output = outputs[0]!;
		switch (plan.kind) {
			case "value":
				return this.#simple(plan, output);
			case "nullable":
				return nullableReader(this.value(plan.nested, [(output as NullableBuilder).nested]), output as NullableBuilder);
			case "low_cardinality":
				return this.#lowCardinality(plan.nested, output as LowCardinalityBuilder);
			case "map":
				return this.value(plan.nested, [(output as MapBuilder).nested]);
			case "array": {
				const array = output as ArrayBuilder;
				return arraysReader(this.value(plan.nested, [array.data]), [array]);
			}
			case "tuple":
				return this.#tuple(plan, output as TupleBuilder);
			case "message": {
				const tuple = output as TupleBuilder;
				const { read, addDefault } = this.message(plan.message, tuple.elements, plan.type);
				const commit = (row: number): void => {
					if (tuple.size <= row) tuple.commit();
				};
				return {
					read: (row) => {
						read(row);
						commit(row);
					},
					addDefault: (row) => {
						addDefault(row);
						commit(row);
					},
				};
			}
			case "columns":
				return this.message(plan.message, outputs);
			case "arrays": {
				const arrays = outputs as readonly ArrayBuilder[];
				const elements = arrays.map(({ data }) => data);
				return arraysReader(this.message(plan.message, elements), arrays);
			}
		}
	}

	#simple(plan: SimplePlan, output: ColumnBuilder): ValueReader {
		const append = valueReader(plan, output, sourceOf(plan.field, this.#decoder), this.#settings);
		const hasPlainDefault = plan.type.id === "uuid" || plan.type.id === "ipv6";
		let fallback: Column | undefined;
		return {
			read: (row) => {
				if (output.size > row) output.pop(1);
				append();
			},
			addDefault: (row) => {
				if (output.size > row) return;
				if (hasPlainDefault) {
					output.appendDefault();
					return;
				}
				if (!fallback) {
					const builder = plan.type.builder(1);
					valueReader(plan, builder, defaultSource(plan.field), this.#settings)();
					fallback = builder.finish();
				}
				output.appendFrom(fallback, 0);
			},
		};
	}

	#lowCardinality(plan: ValuePlan, output: LowCardinalityBuilder): ValueReader {
		let nested: ColumnBuilder | undefined;
		let reader: ValueReader | undefined;
		let fallback: Column | undefined;
		const read = (builder: ColumnBuilder): boolean => {
			if (builder !== nested) reader = this.value(plan, [(nested = builder)]);
			reader!.read(0);
			return true;
		};
		const putDefault = (builder: ColumnBuilder): boolean => {
			if (!fallback) {
				this.value(plan, [builder]).addDefault(0);
				fallback = builder.finish();
			}
			builder.appendFrom(fallback, 0);
			return true;
		};
		return {
			read: (row) => {
				if (output.size > row) output.pop(1);
				output.appendRead(read);
			},
			addDefault: (row) => {
				if (output.size <= row) output.appendRead(putDefault);
			},
		};
	}

	/** Each value of the field is one element of the tuple. */
	#tuple(plan: Extract<ValuePlan, { kind: "tuple" }>, tuple: TupleBuilder): ValueReader {
		const readers = plan.elements.map((element, i) => this.value(element, [tuple.elements[i]!]));
		const { length } = readers;
		let next = 0;
		const addDefault = (row: number): void => {
			if (row > tuple.size) return;
			for (const reader of readers) reader.addDefault(row);
			if (tuple.size <= row) tuple.commit();
		};
		return {
			read: (row) => {
				if (row >= tuple.size) next = 0;
				addDefault(row);
				if (next >= length) {
					throw new DbError(
						"PROTOBUF_BAD_CAST",
						`Column '${plan.column}': More than ${length} elements was read from the field '${plan.field.fullName}' to fit in the data type ${plan.type.name}`,
					);
				}
				readers[next++]!.read(row);
			},
			addDefault,
		};
	}

	/** Reads the message in a field. Not all columns have a field if they are the elements of a tuple. */
	message(plan: MessagePlan, outputs: readonly ColumnBuilder[], tuple?: TupleType): ValueReader {
		const decoder = this.#decoder;
		const fields = this.fields(plan, outputs);
		const fill = tuple ? missingFiller(tuple.names, tuple.elements, missingColumns(plan, outputs.length), outputs) : () => {};
		return {
			read: (row) => {
				decoder.startNested();
				fields.read(row);
				decoder.endNested();
				fill(row);
			},
			addDefault: (row) => {
				fields.addDefault(row);
				fill(row);
			},
		};
	}

	/** Reads the fields of a message up to its end. */
	fields({ fields, parent }: MessagePlan, outputs: readonly ColumnBuilder[]): ValueReader {
		const decoder = this.#decoder;
		const readers = fields.map(({ columns, value }) =>
			this.value(
				value,
				columns.map((column) => outputs[column]!),
			),
		);
		const numbers = Int32Array.from(fields, ({ field }) => field.number);
		const places = new Map(fields.map(({ field }, i) => [field.number, i]));
		/** The message in which each field was read last. */
		const readIn = new Float64Array(fields.length);
		let messages = 0;
		// A wrapper that is there without a value holds the default value, and no null.
		const opened = this.#settings.protobuf.flattensWrappers && parent?.message?.isWrapper ? outputs[0] : undefined;
		const nullable = opened instanceof NullableBuilder ? opened : undefined;
		const count = fields.length;
		return {
			read: (row) => {
				let last = -1;
				messages++;
				for (let number = decoder.nextField(); number !== 0; number = decoder.nextField()) {
					// Fields mostly come in the order of their numbers.
					if (numbers[last] !== number) {
						if (numbers[last + 1] === number) last++;
						else {
							const place = places.get(number);
							if (place === undefined) continue;
							last = place;
						}
					}
					readers[last]!.read(row);
					readIn[last] = messages;
				}
				for (let i = 0; i < count; i++) {
					if (readIn[i] === messages) continue;
					if (!nullable) readers[i]!.addDefault(row);
					else if (nullable.size <= row) {
						nullable.nested.appendDefault();
						nullable.commit(false);
					}
				}
			},
			addDefault: (row) => {
				for (const reader of readers) reader.addDefault(row);
			},
		};
	}
}

/**
 * Makes what appends to the columns that no field is for. Arrays that are parts of one nested column get as many elements as the others
 * have.
 */
export function missingFiller(
	names: readonly ByteString[],
	types: readonly DataType[],
	missing: readonly number[],
	outputs: readonly ColumnBuilder[],
): (row: number) => void {
	const tables = names.map((name, i) => (isArray(types[i]!) && splitName(name)[1] !== "" ? splitName(name)[0] : undefined));
	const isMissing = new Set(missing);
	const fillers = missing.map((column) => {
		const output = outputs[column]!;
		const table = tables[column];
		const other = table === undefined ? -1 : tables.findLastIndex((name, i) => name === table && !isMissing.has(i));
		if (other < 0) return () => output.appendDefault();
		const array = output as ArrayBuilder;
		const model = outputs[other] as ArrayBuilder;
		return (row: number) => {
			const end = row + 1 < model.size ? model.elementsBefore(row + 1) : model.data.size;
			for (let i = model.elementsBefore(row); i < end; i++) array.data.appendDefault();
			array.commit();
		};
	});
	return (row) => {
		for (let i = 0; i < fillers.length; i++) if (outputs[missing[i]!]!.size <= row) fillers[i]!(row);
	};
}

function nullableReader(nested: ValueReader, output: NullableBuilder): ValueReader {
	return {
		read: (row) => {
			nested.read(row);
			output.commit(false);
		},
		addDefault: (row) => {
			if (output.size <= row) output.appendDefault();
		},
	};
}

/** Each value of the field is one element of all of the arrays. */
function arraysReader(element: ValueReader, arrays: readonly ArrayBuilder[]): ValueReader {
	const [first] = arrays;
	return {
		read: (row) => {
			element.read(first!.data.size);
			const isThere = first!.size > row;
			for (const array of arrays) {
				if (isThere) array.reopen();
				array.commit();
			}
		},
		addDefault: (row) => {
			if (first!.size <= row) for (const array of arrays) array.commit();
		},
	};
}
