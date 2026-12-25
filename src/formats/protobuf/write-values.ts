import {
	type Column,
	type ColumnArray,
	type ColumnFixedString,
	type ColumnLowCardinality,
	type ColumnMap,
	type ColumnNullable,
	type ColumnString,
	type ColumnTuple,
	type ColumnVector,
	type ColumnWide,
	isVectorKind,
} from "../../columns/index.ts";
import { bytesToString } from "../../common/bstr.ts";
import { ByteReader, ByteWriter } from "../../common/bytes.ts";
import { TimeZone } from "../../common/calendar.ts";
import { writeDateText, writeDateTime64Words, writeDateTimeText } from "../../common/date-text.ts";
import { DbError } from "../../common/errors.ts";
import { fromScaled, type ScaledType } from "../../functions/core/convert-numbers.ts";
import { type FormatSettings, getSerialization } from "../../serialization/index.ts";
import { writeIpv4Text, writeUuidText } from "../../serialization/quoted.ts";
import { readFloat, readInteger } from "../../serialization/read-number.ts";
import { float32Text, float64Text, writeDecimal, writeDecimal64 } from "../../serialization/write-text.ts";
import { type DataType, type DateTimeType, type EnumType, getServerTimeZone, isDateTime64, isDecimal, isEnum } from "../../types/index.ts";
import type { ProtoField } from "./descriptors.ts";
import type { ProtobufEncoder } from "./encoder.ts";
import { converter, fieldKinds, isFloatKind, isSigned, kindName, loader, type NumberCell, type NumberKind, readKinds } from "./numbers.ts";
import { castTypeName, isText, type MessagePlan, pairsOfEnums, type ValuePlan } from "./plan.ts";

/** Writes columns as fields of messages. */

/** Writes the values of one place in a message. */
export interface ValueWriter {
	/** Takes the columns whose rows are written next. */
	start(columns: readonly Column[]): void;
	write(row: number): void;
}

/** Makes what writes a row of a column. */
type ColumnWriter = (column: Column) => (row: number) => void;

type SimplePlan = Extract<ValuePlan, { kind: "value" }>;

const badCast = ({ column, field }: SimplePlan, value: string, from: string, to: string): DbError =>
	new DbError(
		"PROTOBUF_BAD_CAST",
		`Could not convert value '${value}' from type ${from} to type ${to} while writing field '${field.name}' extracted from column '${column}'`,
	);

/** Makes writers for the parts of a plan. */
export class WriterMaker {
	readonly #encoder: ProtobufEncoder;
	readonly #settings: FormatSettings;
	/** Shows the whole plan, for errors. */
	readonly #describe: () => string;
	readonly #cell: NumberCell = { low: 0, high: 0, value: 0 };

	constructor(encoder: ProtobufEncoder, settings: FormatSettings, describe: () => string) {
		this.#encoder = encoder;
		this.#settings = settings;
		this.#describe = describe;
	}

	/** Values that readers assume anyway are left out. */
	#skipsEmpty(field: ProtoField, knowsWrappers: boolean): boolean {
		if (field.label !== "optional" || field.owner!.isMapEntry) return false;
		if (knowsWrappers && this.#settings.protobuf.writesWrappers && field.message?.isWrapper) return false;
		return field.message !== undefined || !field.hasPresence;
	}

	value(plan: ValuePlan): ValueWriter {
		switch (plan.kind) {
			case "value": {
				const make = this.#simple(plan);
				let write: (row: number) => void;
				return {
					start: ([column]) => {
						write = make(column!);
					},
					write: (row) => write(row),
				};
			}
			case "nullable": {
				const nested = this.value(plan.nested);
				let nulls: Uint8Array;
				return {
					start: ([column]) => {
						const nullable = column as ColumnNullable;
						nested.start([nullable.nested]);
						nulls = nullable.nulls;
					},
					write: (row) => {
						if (nulls[row] === 0) nested.write(row);
					},
				};
			}
			case "low_cardinality": {
				const nested = this.value(plan.nested);
				let indexes: ColumnLowCardinality["indexes"];
				return {
					start: ([column]) => {
						const { dictionary, indexes: found } = column as ColumnLowCardinality;
						nested.start([dictionary]);
						indexes = found;
					},
					write: (row) => nested.write(indexes[row]!),
				};
			}
			case "map": {
				const nested = this.value(plan.nested);
				return { start: ([column]) => nested.start([(column as ColumnMap).nested]), write: nested.write };
			}
			case "array":
				return arraysWriter(this.value(plan.nested), () => {});
			case "tuple": {
				const elements = plan.elements.map((element) => this.value(element));
				return {
					start: ([column]) => {
						for (const [i, element] of elements.entries()) element.start([(column as ColumnTuple).elements[i]!]);
					},
					write: (row) => {
						for (const element of elements) element.write(row);
					},
				};
			}
			case "message": {
				const { start, write } = this.message(plan.message);
				return { start: ([column]) => start((column as ColumnTuple).elements), write };
			}
			case "columns":
				return this.message(plan.message);
			case "arrays": {
				const { names, message } = plan;
				return arraysWriter(this.message(message), (i) => {
					throw new DbError(
						"PROTOBUF_BAD_CAST",
						`Column #0 '${names[0]}' and column #${i} '${names[i]}' are supposed to have equal offsets according to the following serialization tree:\n${this.#describe()}`,
					);
				});
			}
		}
	}

	/** Writes the message in a field. */
	message(plan: MessagePlan): ValueWriter {
		const encoder = this.#encoder;
		const { number, kind, message } = plan.parent!;
		const isGroup = kind === "group";
		const skipsEmpty = this.#skipsEmpty(plan.parent!, true);
		const skipsNull = this.#settings.protobuf.writesWrappers && message!.isWrapper;
		const fields = this.fields(plan);
		let first: Column;
		return {
			start: (columns) => {
				first = columns[0]!;
				fields.start(columns);
			},
			write: (row) => {
				const before = encoder.length;
				const start = encoder.startNested(number, isGroup);
				fields.write(row);
				encoder.endNested(number, isGroup, start, before, skipsEmpty || (skipsNull && first.isNullAt(row)));
			},
		};
	}

	/** Writes the fields of a message without anything around them. */
	fields({ fields }: MessagePlan): ValueWriter {
		const encoder = this.#encoder;
		const writers = fields.map(({ columns, field, value }) => {
			const writer = this.value(value);
			const { start } = writer;
			let { write } = writer;
			if (field.isPacked) {
				const { number } = field;
				const { write: writeItems } = writer;
				write = (row) => {
					const before = encoder.length;
					const place = encoder.startPacked(number);
					writeItems(row);
					encoder.endPacked(number, place, before);
				};
			}
			return { columns, start, write };
		});
		return {
			start: (columns) => {
				for (const writer of writers) writer.start(writer.columns.map((column) => columns[column]!));
			},
			write: (row) => {
				for (let i = 0; i < writers.length; i++) writers[i]!.write(row);
			},
		};
	}

	#simple(plan: SimplePlan): ColumnWriter {
		const { type, field } = plan;
		const { id } = type;
		if (id === "string" || id === "fixed_string") return isText(field) ? this.#bytes(field) : this.#parsed(plan);
		// These addresses are written as they stand in memory.
		if (id === "ipv6") return this.#bytes(field);
		if (isText(field)) return this.#text(field, textWriter(type, this.#settings));
		if (isEnum(type) && field.enum) return this.#enum(plan, type);
		if (isDecimal(type) || isDateTime64(type)) return this.#scaled(plan, type);
		return this.#number(plan);
	}

	/** Makes what writes the number in the cell, which has to be of the kind that the field has. */
	#put({ kind, number }: ProtoField, skipsEmpty: boolean): () => void {
		const cell = this.#cell;
		const encoder = this.#encoder;
		const puts: Readonly<Partial<Record<typeof kind, () => void>>> = {
			sint32: () => encoder.zigZag(number, cell.low, cell.high),
			sint64: () => encoder.zigZag(number, cell.low, cell.high),
			fixed32: () => encoder.fixed32(number, cell.low),
			sfixed32: () => encoder.fixed32(number, cell.low),
			fixed64: () => encoder.fixed64(number, cell.low, cell.high),
			sfixed64: () => encoder.fixed64(number, cell.low, cell.high),
			float: () => encoder.float(number, cell.value),
			double: () => encoder.double(number, cell.value),
		};
		const put = puts[kind] ?? (() => encoder.integer(number, cell.low, cell.high));
		if (!skipsEmpty) return put;
		if (kind === "float" || kind === "double") {
			return () => {
				if (cell.value !== 0) put();
			};
		}
		return () => {
			if (cell.low !== 0 || cell.high !== 0) put();
		};
	}

	#number(plan: SimplePlan): ColumnWriter {
		const { type, field } = plan;
		const cell = this.#cell;
		const put = this.#put(field, this.#skipsEmpty(field, false));
		if (field.kind === "bool") return this.#bool(plan, put);
		const to = field.enum ? "i32" : readKinds[field.kind]!;
		const numbers = field.enum && new Set(field.enum.values.map((value) => value.number));
		return (column) => {
			const kind = column.kind as NumberKind;
			const load = loader(cell, column, to);
			// Wide integers are floats already.
			const convert = isVectorKind(kind) ? converter(cell, kind, to) : undefined;
			return (row) => {
				load(row);
				if (convert && !convert()) throw badCast(plan, numberText(column, type, row), castTypeName(type), kindName(to));
				if (numbers) {
					cell.high = cell.low >> 31;
					if (!numbers.has(cell.low)) throw badCast(plan, String(cell.low), castTypeName(type), "enum");
				}
				put();
			};
		};
	}

	/** Fields of the type `bool` take only 0 and 1. */
	#bool(plan: SimplePlan, put: () => void): ColumnWriter {
		const { type } = plan;
		const cell = this.#cell;
		cell.high = 0;
		return (column) => (row) => {
			const value = column.get(row) as number | bigint;
			if (Number(value) !== 0 && Number(value) !== 1) throw badCast(plan, numberText(column, type, row), castTypeName(type), "bool");
			cell.low = Number(value);
			cell.high = 0;
			put();
		};
	}

	#bytes(field: ProtoField): ColumnWriter {
		const encoder = this.#encoder;
		const { number } = field;
		const skipsEmpty = this.#skipsEmpty(field, false);
		return (column) => {
			if (column.kind === "fixed_string") {
				const { chars, width } = column as ColumnFixedString;
				return (row) => encoder.bytesField(number, chars, row * width, (row + 1) * width);
			}
			const { chars, offsets } = column as ColumnString;
			return (row) => {
				const start = offsets[row]!;
				const end = offsets[row + 1]!;
				if (end > start || !skipsEmpty) encoder.bytesField(number, chars, start, end);
			};
		};
	}

	/** Takes values out of texts. */
	#parsed(plan: SimplePlan): ColumnWriter {
		const { field } = plan;
		const cell = this.#cell;
		const put = this.#put(field, this.#skipsEmpty(field, false));
		const kind = fieldKinds[field.kind]!;
		const parse = (text: ByteReader): void => {
			if (isFloatKind(kind)) cell.value = readFloat(text, kind === "f32", true)!;
			else {
				const whole = readInteger(text, isSigned(kind), true)!;
				cell.low = typeof whole === "number" ? whole | 0 : Number(BigInt.asIntN(32, whole));
				if (kind === "i32") cell.high = cell.low >> 31;
				else if (kind === "u32") cell.high = 0;
				else cell.high = typeof whole === "number" ? Math.floor(whole / 4294967296) | 0 : Number(BigInt.asIntN(32, whole >> 32n));
			}
		};
		let words: ReadonlyMap<string, number> | undefined;
		if (field.enum) words = new Map(field.enum.values.map(({ name, number }) => [name, number]));
		else if (field.kind === "bool") words = new Map(Object.entries({ false: 0, true: 1 }));
		const find = (text: string): void => {
			const number = words!.get(text);
			if (number === undefined) throw badCast(plan, text, "string", field.kind);
			cell.low = number;
			cell.high = number >> 31;
		};
		return (column) => {
			const isFixed = column.kind === "fixed_string";
			const { chars: bytes } = column as ColumnString | ColumnFixedString;
			const offsets = isFixed ? undefined : (column as ColumnString).offsets;
			const width = isFixed ? (column as ColumnFixedString).width : 0;
			return (row) => {
				const start = offsets ? offsets[row]! : row * width;
				const end = offsets ? offsets[row + 1]! : start + width;
				if (words) find(bytesToString(bytes, start, end));
				else {
					try {
						parse(new ByteReader(bytes, start, end));
					} catch (error) {
						if (!(error instanceof DbError)) throw error;
						throw badCast(plan, bytesToString(bytes, start, end), "string", kindName(kind));
					}
				}
				put();
			};
		};
	}

	/** Writes the numbers that values of an enum have in the enum of the field. */
	#enum(plan: SimplePlan, type: EnumType): ColumnWriter {
		const { field } = plan;
		const cell = this.#cell;
		const numbers = new Map(pairsOfEnums(type, field).toReversed());
		const put = this.#put(field, this.#skipsEmpty(field, false));
		return (column) => {
			const { data } = column as ColumnVector;
			return (row) => {
				const value = data[row] as number;
				const number = numbers.get(value);
				if (number === undefined) throw badCast(plan, String(value), type.name, "enum");
				cell.low = number;
				cell.high = number >> 31;
				put();
			};
		};
	}

	#text(field: ProtoField, write: TextWriter): ColumnWriter {
		const encoder = this.#encoder;
		const { number } = field;
		const skipsEmpty = this.#skipsEmpty(field, false);
		const text = new ByteWriter(64);
		return (column) => (row) => {
			text.clear();
			write(text, column, row);
			if (text.length > 0 || !skipsEmpty) encoder.bytesField(number, text.bytes, 0, text.length);
		};
	}

	/** Decimals and `datetime64` as numbers. */
	#scaled(plan: SimplePlan, type: ScaledType): ColumnWriter {
		const { field } = plan;
		const cell = this.#cell;
		const put = this.#put(field, this.#skipsEmpty(field, false));
		const factor = 10 ** type.scale;
		if (field.kind === "bool") {
			return (column) => (row) => {
				const value = Number(column.get(row));
				if (value !== 0 && value !== factor) {
					const text = new ByteWriter(64);
					writeScaled(text, column, row, type.scale);
					throw badCast(plan, text.toString(), type.id, "bool");
				}
				cell.low = value === 0 ? 0 : 1;
				cell.high = 0;
				put();
			};
		}
		const kind = fieldKinds[field.kind]!;
		const isFloat = isFloatKind(kind);
		const least = kind === "i32" ? -(2 ** 31) : isSigned(kind) ? -(2 ** 53) : 0;
		const most = kind === "i32" ? 2 ** 31 - 1 : kind === "u32" ? 2 ** 32 - 1 : 2 ** 53;
		return (column) => (row) => {
			const value = Number(column.get(row));
			const quotient = value / factor;
			const whole = Math.trunc(quotient);
			if (Math.abs(value) <= Number.MAX_SAFE_INTEGER && (isFloat || (whole >= least && whole <= most))) {
				cell.value = kind === "f32" ? Math.fround(Math.fround(value) / factor) : quotient;
				cell.low = whole | 0;
				cell.high = Math.floor(whole / 4294967296) | 0;
			} else loader(cell, fromScaled(column.slice(row, row + 1), type, kind, 1), kind)(0);
			put();
		};
	}
}

/** Shares the walk over the elements of arrays. `differ` hears of columns with other lengths than the first one has. */
function arraysWriter(element: ValueWriter, differ: (column: number) => void): ValueWriter {
	let offsets: Uint32Array;
	return {
		start: (columns) => {
			const arrays = columns as readonly ColumnArray[];
			offsets = arrays[0]!.offsets;
			for (const [i, array] of arrays.entries()) {
				if (array.offsets !== offsets && array.offsets.some((offset, row) => offset !== offsets[row])) differ(i);
			}
			element.start(arrays.map(({ data }) => data));
		},
		write: (row) => {
			const end = offsets[row + 1]!;
			for (let i = offsets[row]!; i < end; i++) element.write(i);
		},
	};
}

type TextWriter = (output: ByteWriter, column: Column, row: number) => void;

function writeScaled(output: ByteWriter, column: Column, row: number, scale: number): void {
	if (column.kind === "i32") {
		const value = (column as ColumnVector).data[row] as number;
		writeDecimal64(output, value, value >> 31, scale, false);
	} else if (column.kind === "i64") {
		const { words } = column as ColumnVector;
		writeDecimal64(output, words[2 * row]!, words[2 * row + 1]!, scale, false);
	} else writeDecimal(output, column.get(row) as bigint, scale, false);
}

/** Writes values as texts, whatever the settings say about these. */
function textWriter(type: DataType, settings: FormatSettings): TextWriter {
	if (isEnum(type)) return (output, column, row) => output.text(type.nameOf(column.get(row) as number));
	if (isDateTime64(type)) {
		const { scale } = type;
		const zone = TimeZone.get(getServerTimeZone());
		return (output, column, row) => {
			const { words } = column as ColumnVector;
			writeDateTime64Words(output, words[2 * row]!, words[2 * row + 1]!, scale, zone);
		};
	}
	if (isDecimal(type)) return (output, column, row) => writeScaled(output, column, row, type.scale);
	switch (type.id) {
		case "date":
			return (output, column, row) => writeDateText(output, column.get(row) as number);
		case "datetime": {
			const zone = TimeZone.get((type as DateTimeType).timeZone);
			return (output, column, row) => writeDateTimeText(output, column.get(row) as number, zone);
		}
		case "ipv4":
			return (output, column, row) => writeIpv4Text(output, column.get(row) as number);
		case "uuid":
			return (output, column, row) => {
				const { data } = column as ColumnWide;
				writeUuidText(output, new Uint8Array(data.buffer, data.byteOffset + row * 16, 16), 0);
			};
		case "aggregate_function": {
			const serialization = getSerialization(type);
			return (output, column, row) => serialization.writeBinary(column, row, output, settings);
		}
		default:
			return (output, column, row) => output.text(numberText(column, type, row));
	}
}

function numberText(column: Column, { id }: DataType, row: number): string {
	const value = column.get(row) as number | bigint;
	if (id === "ipv4") return [24, 16, 8, 0].map((shift) => (Number(value) >>> shift) & 255).join(".");
	if (column.kind === "f32") return float32Text(value as number);
	return column.kind === "f64" ? float64Text(value as number) : String(value);
}
