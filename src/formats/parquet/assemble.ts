import { type Column, ColumnFixedString, ColumnString, ColumnVector, ColumnWide } from "../../columns/index.ts";
import { DecimalType } from "../../types/index.ts";
import { floatOfHalf } from "../arrow/array-data.ts";
import { ArrowError, invalid } from "../arrow/errors.ts";
import { type ArrowArray, type ArrowType, describeArrow } from "../arrow/types.ts";
import type { LeafRows } from "./leaf-reader.ts";
import type { Leaf, Levels, SchemaField } from "./schema.ts";
import type { FixedValues, TextValues } from "./values.ts";

/** Builds arrays of Arrow out of the values and levels of the columns of a Parquet file. */

const narrowKinds = { int8: "i8", int16: "i16", uint8: "u8", uint16: "u16" } as const;

/** Whole numbers of 4 or 8 bytes as decimals of any size. */
function decimalsOfNumbers(values: FixedValues, slots: number, target: Column): Column {
	const isLong = values.width === 8;
	const { words } = values;
	if (target instanceof ColumnVector) {
		if (target.kind === "i32") {
			if (!isLong) return new ColumnVector("i32", words.subarray(0, slots));
			const data = new Int32Array(slots);
			for (let i = 0; i < slots; i++) data[i] = words[2 * i]!;
			return new ColumnVector("i32", data);
		}
		if (isLong) return new ColumnVector("i64", new BigInt64Array(words.buffer, 0, slots));
		const data = new Int32Array(slots * 2);
		for (let i = 0; i < slots; i++) {
			data[2 * i] = words[i]!;
			data[2 * i + 1] = words[i]! >> 31;
		}
		return new ColumnVector("i64", new BigInt64Array(data.buffer));
	}
	const { kind } = target as ColumnWide;
	const width = kind === "i128" ? 4 : 8;
	const data = new Int32Array(slots * width);
	for (let i = 0; i < slots; i++) {
		const low = words[isLong ? 2 * i : i]!;
		const high = isLong ? words[2 * i + 1]! : low >> 31;
		data[i * width] = low;
		data[i * width + 1] = high;
		data.fill(high >> 31, i * width + 2, (i + 1) * width);
	}
	return new ColumnWide(kind as "i128" | "i256", new BigUint64Array(data.buffer));
}

/** Turns numbers whose highest byte comes first into columns. `place` gives the start and the end of each. */
function decimalsOfBytes(
	chars: Uint8Array,
	slots: number,
	startOf: (slot: number) => number,
	endOf: (slot: number) => number,
	target: Column,
): Column {
	const width = target instanceof ColumnVector ? (target.kind === "i32" ? 4 : 8) : (target as ColumnWide).kind === "i128" ? 16 : 32;
	const bytes = new Uint8Array(slots * width);
	for (let i = 0; i < slots; i++) {
		const start = startOf(i);
		let from = endOf(i);
		if (from === start) continue;
		const sign = chars[start]! >= 128 ? 255 : 0;
		const stop = (i + 1) * width;
		let to = i * width;
		while (from > start && to < stop) bytes[to++] = chars[--from]!;
		if (sign !== 0) bytes.fill(sign, to, stop);
	}
	if (target instanceof ColumnVector) {
		return target.kind === "i32"
			? new ColumnVector("i32", new Int32Array(bytes.buffer))
			: new ColumnVector("i64", new BigInt64Array(bytes.buffer));
	}
	return new ColumnWide((target as ColumnWide).kind as "i128" | "i256", new BigUint64Array(bytes.buffer));
}

/** The nanoseconds of times that are a day of the Julian calendar behind the nanoseconds of the day. */
function julianTimes(words: Int32Array, slots: number, nulls: Uint8Array | undefined): Column {
	const data = new Int32Array(slots * 2);
	for (let i = 0; i < slots; i++) {
		if (nulls?.[i] === 1) continue;
		// A day has 1318359375 * 2 ** 16 nanoseconds.
		const day = (words[3 * i + 2]! - 2_440_588) * 1_318_359_375;
		const dayHigh = Math.floor(day / 65536);
		const low = (day - dayHigh * 65536) * 65536 + (words[3 * i]! >>> 0);
		data[2 * i] = low;
		data[2 * i + 1] = dayHigh + words[3 * i + 1]! + Math.floor(low / 2 ** 32);
	}
	return new ColumnVector("i64", new BigInt64Array(data.buffer));
}

/** A size that is wrong for a decimal is an error for rows without a value too. */
function checkLengths(type: ArrowType, { offsets }: TextValues, slots: number): void {
	const most = type.id === "decimal256" ? 32 : 16;
	for (let i = 0; i < slots; i++)
		if (offsets[i + 1]! - offsets[i]! > most) throw invalid(`Invalid BYTE_ARRAY length for ${describeArrow(type)}`);
}

function toColumn(type: ArrowType, leaf: Leaf, { values, slots, nulls }: LeafRows): Column {
	if (leaf.physical === "BYTE_ARRAY") {
		const { offsets, chars } = values as TextValues;
		if (type.id === "decimal" || type.id === "decimal256") {
			checkLengths(type, values as TextValues, slots);
			const target = new DecimalType(type.precision, type.scale).createColumn();
			return decimalsOfBytes(
				chars,
				slots,
				(i) => offsets[i]!,
				(i) => offsets[i + 1]!,
				target,
			);
		}
		return new ColumnString(offsets.length === slots + 1 ? offsets : offsets.slice(0, slots + 1), chars.subarray(0, offsets[slots]!));
	}
	const fixed = values as FixedValues;
	const { words, bytes, width } = fixed;
	const { buffer } = words;
	switch (type.id) {
		case "bool":
			return new ColumnVector("u8", bytes.subarray(0, slots));
		case "int8":
		case "int16":
		case "uint8":
		case "uint16": {
			const column = ColumnVector.of(narrowKinds[type.id], []);
			const data = new (column.data.constructor as Uint8ArrayConstructor)(slots);
			for (let i = 0; i < slots; i++) data[i] = words[i]!;
			return new ColumnVector(narrowKinds[type.id], data);
		}
		case "int32":
		case "date32":
		case "time32":
			return new ColumnVector("i32", words.subarray(0, slots));
		case "uint32":
			return new ColumnVector("u32", new Uint32Array(buffer, 0, slots));
		case "uint64":
			return new ColumnVector("u64", new BigUint64Array(buffer, 0, slots));
		case "int64":
		case "time64":
		case "duration":
			return new ColumnVector("i64", new BigInt64Array(buffer, 0, slots));
		case "timestamp":
			if (leaf.physical === "INT96") return julianTimes(words, slots, nulls);
			return new ColumnVector("i64", new BigInt64Array(buffer, 0, slots));
		case "halffloat":
			return new ColumnVector("f32", Float32Array.from(new Uint16Array(buffer, 0, slots), floatOfHalf));
		case "float":
			return new ColumnVector("f32", new Float32Array(buffer, 0, slots));
		case "double":
			return new ColumnVector("f64", new Float64Array(buffer, 0, slots));
		case "fixed_size_binary":
			return new ColumnFixedString(width, bytes.subarray(0, slots * width));
		case "decimal":
		case "decimal256": {
			const target = new DecimalType(type.precision, type.scale).createColumn();
			if (leaf.physical !== "FIXED_LEN_BYTE_ARRAY") return decimalsOfNumbers(fixed, slots, target);
			if (width > 32 || (width > 16 && type.id === "decimal")) {
				const most = type.id === "decimal" ? 16 : 32;
				throw invalid(`Length of byte array passed to Decimal${most * 8}::FromBigEndian was ${width}, but must be between 1 and ${most}`);
			}
			return decimalsOfBytes(
				bytes,
				slots,
				(i) => i * width,
				(i) => (i + 1) * width,
				target,
			);
		}
		default:
			throw new ArrowError("NotImplemented", `No support for reading columns of type ${describeArrow(type)}`);
	}
}

/** Where the entries of the lists start, as the levels of a column inside of them say. */
function listOffsets({ levels, definitions, repetitions }: LeafRows, { definition, repetition, ancestor }: Levels): Uint32Array {
	const offsets = new Uint32Array(levels + 1);
	let lists = 0;
	let entries = 0;
	for (let i = 0; i < levels; i++) {
		const level = definitions[i]!;
		const repeated = repetitions[i]!;
		// Belongs to a list further inside, or to an empty one further outside.
		if (level < ancestor || repeated > repetition) continue;
		if (repeated !== repetition) offsets[lists++] = entries;
		if (repeated === repetition || level >= definition) entries++;
	}
	offsets[lists] = entries;
	return offsets.subarray(0, lists + 1);
}

/** A field of which only the parts are left that a query needs. */
export interface FieldReader {
	readonly field: SchemaField;
	readonly children: readonly FieldReader[];
}

/** Leaves out all columns that are not wanted; undefined if nothing is left. */
export function pruneField(field: SchemaField, isWanted: (leaf: Leaf) => boolean): FieldReader | undefined {
	if (field.leaf) return isWanted(field.leaf) ? { field, children: [] } : undefined;
	const children: FieldReader[] = [];
	for (const child of field.children) {
		const kept = pruneField(child, isWanted);
		if (kept) children.push(kept);
	}
	return children.length === 0 ? undefined : { field, children };
}

/** Some column inside of a field; one outside of further lists if there is one. */
function someLeaf({ field, children }: FieldReader): Leaf {
	if (field.leaf) return field.leaf;
	return children.map(someLeaf).reduce((best, leaf) => (leaf.maxRepetition < best.maxRepetition ? leaf : best));
}

/** Puts together the array of a field. */
export function assemble(reader: FieldReader, rowsOf: (leaf: Leaf) => LeafRows): ArrowArray {
	const { field: schema, children } = reader;
	const { field, leaf, levels } = schema;
	const { type } = field;
	if (leaf) {
		const rows = rowsOf(leaf);
		const nulls = field.nullable ? rows.nulls : undefined;
		if (type.id === "null") return { type, length: rows.slots };
		return { type, length: rows.slots, nulls, values: toColumn(type, leaf, rows) };
	}
	const arrays = children.map((child) => assemble(child, rowsOf));
	if (type.id === "struct") {
		const fields = children.map((child, i) => ({ ...child.field.field, type: arrays[i]!.type }));
		return { type: { id: "struct", fields }, length: arrays[0]!.length, children: arrays };
	}
	const offsets = listOffsets(rowsOf(someLeaf(reader)), levels);
	const item = { ...(type as { item: typeof field }).item, type: arrays[0]!.type };
	// Without its key or its value a map is but a list.
	const isMap = type.id === "map" && item.type.id === "struct" && item.type.fields.length === 2;
	return {
		type: isMap ? { id: "map", item } : { ...(type.id === "map" ? {} : type), id: "list", item },
		length: offsets.length - 1,
		offsets,
		children: arrays,
	};
}
