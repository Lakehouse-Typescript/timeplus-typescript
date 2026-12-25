/** Values as the bytes that Proton keeps them as in tables of aggregate functions (`serializeValueIntoArena`). */
import {
	type ArrayBuilder,
	type Column,
	ColumnArray,
	type ColumnBuilder,
	ColumnFixedString,
	ColumnMap,
	ColumnNullable,
	ColumnString,
	ColumnTuple,
	ColumnVariant,
	ColumnVector,
	ColumnWide,
	type MapBuilder,
	type NullableBuilder,
	type StringBuilder,
	type TupleBuilder,
	VariantValue,
} from "../columns/index.ts";
import { ByteReader, ByteWriter } from "../common/bytes.ts";
import { DbError } from "../common/errors.ts";
import {
	type ArrayType,
	type DataType,
	type MapType,
	type NullableType,
	parseType,
	type TupleType,
	type VariantType,
} from "../types/index.ts";
import { valueCodec } from "./value-codec.ts";

const NO_VARIANT = 255;

/** Makes the function that writes the value of one row. */
export function arenaWriter(column: Column): (row: number, output: ByteWriter) => void {
	if (column instanceof ColumnVector || column instanceof ColumnWide) {
		const { data } = column;
		const width = (data.byteLength / column.size) | 0 || data.BYTES_PER_ELEMENT;
		const bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
		return (row, output) => output.append(bytes.subarray(row * width, (row + 1) * width));
	}
	if (column instanceof ColumnFixedString) {
		const { chars, width } = column;
		return (row, output) => output.append(chars.subarray(row * width, (row + 1) * width));
	}
	if (column instanceof ColumnString) {
		const { chars, offsets } = column;
		return (row, output) => {
			const start = offsets[row]!;
			const end = offsets[row + 1]!;
			// strings end with a zero, which counts
			output.u32(end - start + 1);
			output.u32(0);
			output.append(chars.subarray(start, end));
			output.u8(0);
		};
	}
	if (column instanceof ColumnNullable) {
		const { nulls } = column;
		const nested = arenaWriter(column.nested);
		return (row, output) => {
			output.u8(nulls[row]!);
			if (nulls[row] === 0) nested(row, output);
		};
	}
	if (column instanceof ColumnArray) {
		const { offsets } = column;
		const nested = arenaWriter(column.data);
		return (row, output) => {
			output.u32(offsets[row + 1]! - offsets[row]!);
			output.u32(0);
			for (let i = offsets[row]!; i < offsets[row + 1]!; i++) nested(i, output);
		};
	}
	if (column instanceof ColumnMap) return arenaWriter(column.nested);
	if (column instanceof ColumnTuple) {
		const elements = column.elements.map(arenaWriter);
		return (row, output) => {
			for (const element of elements) element(row, output);
		};
	}
	if (column instanceof ColumnVariant && column.kind === "variant") {
		const variants = column.variants.map(arenaWriter);
		const { discriminators, offsets } = column;
		return (row, output) => {
			const which = discriminators[row]!;
			output.u8(which);
			if (which !== NO_VARIANT) variants[which]!(offsets[row]!, output);
		};
	}
	if (column.size === 0) return () => {};
	throw new DbError("NOT_IMPLEMENTED", "Method serializeValueIntoArena is not supported for the column");
}

/** Makes the function that reads what {@link arenaWriter} has written and appends the value to a column. */
export function arenaReader(type: DataType): (input: ByteReader, output: ColumnBuilder) => void {
	switch (type.id) {
		case "string":
			return (input, output) => {
				output.append(input.text(Number(input.u64()) - 1));
				input.position++;
			};
		case "nullable": {
			const nested = arenaReader((type as NullableType).nested);
			return (input, output) => {
				if (input.u8() !== 0) {
					output.appendDefault();
					return;
				}
				nested(input, (output as NullableBuilder).nested);
				(output as NullableBuilder).commit(false);
			};
		}
		case "array": {
			const nested = arenaReader((type as ArrayType).nested);
			return (input, output) => {
				const size = Number(input.u64());
				for (let i = 0; i < size; i++) nested(input, (output as ArrayBuilder).data);
				(output as ArrayBuilder).commit();
			};
		}
		case "map": {
			const { key, value } = type as MapType;
			const readKey = arenaReader(key);
			const readValue = arenaReader(value);
			return (input, output) => {
				const pairs = (output as MapBuilder).nested;
				const pair = pairs.data as TupleBuilder;
				const size = Number(input.u64());
				for (let i = 0; i < size; i++) {
					readKey(input, pair.elements[0]!);
					readValue(input, pair.elements[1]!);
					pair.commit();
				}
				pairs.commit();
			};
		}
		case "tuple": {
			const elements = (type as TupleType).elements.map(arenaReader);
			return (input, output) => {
				const tuple = output as TupleBuilder;
				for (let i = 0; i < elements.length; i++) elements[i]!(input, tuple.elements[i]!);
				tuple.commit();
			};
		}
		case "variant": {
			const { variants } = type as VariantType;
			const readers = variants.map((variant) => ({ name: variant.name, read: arenaReader(parseType(variant.name)), type: variant }));
			return (input, output) => {
				const which = input.u8();
				if (which === NO_VARIANT) {
					output.append(null);
					return;
				}
				const { name, read, type: chosen } = readers[which]!;
				const one = chosen.builder(1);
				read(input, one);
				output.append(new VariantValue(name, one.finish().get(0)));
			};
		}
		default: {
			const codec = valueCodec(type);
			return (input, output) => output.append(codec.read(input));
		}
	}
}

/** Whether the bytes of a value alone tell it from all others, so that tables need no lengths. */
export function isPlain(type: DataType): boolean {
	switch (type.id) {
		case "nullable":
		case "map":
		case "tuple":
		case "variant":
		case "dynamic":
		case "json":
		case "aggregate_function":
		case "nothing":
			return false;
		case "array":
			return isFixed((type as ArrayType).nested);
		default:
			return true;
	}
}

function isFixed(type: DataType): boolean {
	return isPlain(type) && type.id !== "string" && type.id !== "array" && type.id !== "low_cardinality";
}

/** The bytes that stand for one row in a table, after {@link RowBytes.load}. */
export interface RowBytes {
	bytes: Uint8Array;
	start: number;
	end: number;
	load(row: number): void;
}

/** Rows of one column as the bytes of their values, without lengths. Only for types with {@link isPlain}. */
export function plainRows(column: Column): RowBytes {
	let base = column;
	while (base instanceof ColumnArray) base = base.data;
	let bytes: Uint8Array;
	let width = 1;
	if (base instanceof ColumnVector || base instanceof ColumnWide) {
		const { data } = base;
		bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
		width = base.size > 0 ? data.byteLength / base.size : 1;
	} else {
		bytes = (base as ColumnString | ColumnFixedString).chars;
		if (base instanceof ColumnFixedString) width = base.width;
	}
	const offsets = column instanceof ColumnArray || column instanceof ColumnString ? column.offsets : undefined;
	return {
		bytes,
		start: 0,
		end: 0,
		load(row) {
			this.start = (offsets ? offsets[row]! : row) * width;
			this.end = (offsets ? offsets[row + 1]! : row + 1) * width;
		},
	};
}

/** Rows of some columns as the bytes of {@link arenaWriter} one after the other. */
export function arenaRows(columns: readonly Column[]): RowBytes {
	const output = new ByteWriter();
	const writers = columns.map(arenaWriter);
	return {
		bytes: output.bytes,
		start: 0,
		end: 0,
		load(row) {
			output.clear();
			for (let i = 0; i < writers.length; i++) writers[i]!(row, output);
			this.bytes = output.bytes;
			this.end = output.length;
		},
	};
}

/** Appends a value from the bytes of {@link plainRows}. */
export function plainReader(type: DataType): (bytes: Uint8Array, output: ColumnBuilder) => void {
	if (type.id === "string") return (bytes, output) => (output as StringBuilder).appendBytes(bytes);
	if (type.id !== "array") {
		const read = arenaReader(type);
		return (bytes, output) => read(new ByteReader(bytes), output);
	}
	const read = arenaReader((type as ArrayType).nested);
	return (bytes, output) => {
		const input = new ByteReader(bytes);
		while (input.position < bytes.length) read(input, (output as ArrayBuilder).data);
		(output as ArrayBuilder).commit();
	};
}

/** Turns keys from {@link arenaRows} back into columns. */
export function arenaColumns(types: readonly DataType[], keys: Iterable<Uint8Array>): Column[] {
	const readers = types.map(arenaReader);
	const builders = types.map((type) => type.builder());
	for (const key of keys) {
		const input = new ByteReader(key);
		for (let i = 0; i < readers.length; i++) readers[i]!(input, builders[i]!);
	}
	return builders.map((builder) => builder.finish());
}

/** Turns keys from {@link plainRows} back into a column. */
export function plainColumn(type: DataType, keys: Iterable<Uint8Array>): Column {
	const read = plainReader(type);
	const builder = type.builder();
	for (const key of keys) read(key, builder);
	return builder.finish();
}
