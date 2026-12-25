/** Hashes of the rows of columns, for shards, groups and sets. */
import type { AggregateFunctionType } from "../../aggregates/aggregate-function.ts";
import {
	type Column,
	type ColumnAggregateState,
	type ColumnArray,
	type ColumnConst,
	type ColumnFixedString,
	type ColumnLowCardinality,
	type ColumnMap,
	type ColumnNullable,
	type ColumnObject,
	type ColumnString,
	type ColumnTuple,
	type ColumnVariant,
	type ColumnVector,
	type ColumnWide,
	NULL_DISCRIMINATOR,
	type NumberArray,
} from "../../columns/index.ts";
import type {
	ArrayType,
	DataType,
	JsonType,
	LowCardinalityType,
	MapType,
	NullableType,
	TupleType,
	VariantType,
} from "../../types/index.ts";
import { ByteWriter } from "../bytes.ts";
import { DbError } from "../errors.ts";
import { crc32cWords, weakHashBytes } from "./crc.ts";
import type { SipHash } from "./sip.ts";

function wordsOf(data: ArrayBufferView): Int32Array {
	return new Int32Array(data.buffer, data.byteOffset, data.byteLength / 4);
}

/** The bytes of a state, as Proton hashes it. The type is needed because a column of states does not know its function. */
function stateBytes(column: ColumnAggregateState, row: number, type: DataType | undefined): Uint8Array {
	if (type?.id !== "aggregate_function") throw new DbError("LOGICAL_ERROR", "The hash of a state needs its type");
	const writer = new ByteWriter();
	(type as AggregateFunctionType).function.serialize(column.states[row]!.state, writer);
	return writer.view();
}

function freshHashes(size: number): Uint32Array {
	return new Uint32Array(size).fill(0xffffffff);
}

/** For 8 to 32 bits: the bits of each value without its sign, in the low word of a 64-bit number. */
function weakHashSmall(data: Uint8Array | Uint16Array | Int32Array | Uint32Array, hash: Uint32Array): void {
	for (let i = 0; i < hash.length; i++) hash[i] = crc32cWords(hash[i]!, data[i]!, 0);
}

/**
 * Mixes the value of each row into `hash`, which has one word for each row and starts with 0xffffffff. This is `weak_hash32`, which also
 * chooses the shard of a row. Give the type if the column can hold states of aggregate functions or decimals.
 */
export function updateWeakHash(column: Column, hash: Uint32Array, type?: DataType): void {
	switch (column.kind) {
		case "u8":
		case "i8":
		case "u16":
		case "i16":
		case "u32":
		case "i32":
		case "f32": {
			const { data } = column as ColumnVector;
			if (type?.id === "decimal32") {
				// A decimal is widened with its sign.
				const values = data as Int32Array;
				for (let i = 0; i < hash.length; i++) hash[i] = crc32cWords(hash[i]!, values[i]!, values[i]! >> 31);
				return;
			}
			const { buffer, byteOffset, length, BYTES_PER_ELEMENT: width } = data as NumberArray;
			if (width === 1) weakHashSmall(new Uint8Array(buffer, byteOffset, length), hash);
			else if (width === 2) weakHashSmall(new Uint16Array(buffer, byteOffset, length), hash);
			else weakHashSmall(new Int32Array(buffer, byteOffset, length), hash);
			return;
		}
		case "u64":
		case "i64":
		case "f64": {
			const words = wordsOf((column as ColumnVector).data);
			for (let i = 0; i < hash.length; i++) hash[i] = crc32cWords(hash[i]!, words[2 * i]!, words[2 * i + 1]!);
			return;
		}
		case "u128":
		case "i128":
		case "u256":
		case "i256": {
			const words = wordsOf((column as ColumnWide).data);
			const width = (column as ColumnWide).words * 2;
			for (let i = 0; i < hash.length; i++) {
				let value = hash[i]!;
				for (let k = i * width; k < (i + 1) * width; k += 2) value = crc32cWords(value, words[k]!, words[k + 1]!);
				hash[i] = value;
			}
			return;
		}
		case "string": {
			const { chars, offsets } = column as ColumnString;
			for (let i = 0; i < hash.length; i++) hash[i] = weakHashBytes(hash[i]!, chars, offsets[i]!, offsets[i + 1]!);
			return;
		}
		case "fixed_string": {
			const { chars, width } = column as ColumnFixedString;
			for (let i = 0; i < hash.length; i++) hash[i] = weakHashBytes(hash[i]!, chars, i * width, (i + 1) * width);
			return;
		}
		case "array": {
			const { offsets, data } = (column as ColumnArray).compact();
			const inner = freshHashes(data.size);
			updateWeakHash(data, inner, (type as ArrayType | undefined)?.nested);
			for (let i = 0; i < hash.length; i++) {
				let value = crc32cWords(-1, hash[i]!, 0);
				for (let k = offsets[i]!; k < offsets[i + 1]!; k++) value = crc32cWords(value, inner[k]!, 0);
				hash[i] = value;
			}
			return;
		}
		case "map":
			updateWeakHash((column as ColumnMap).nested, hash, (type as MapType | undefined)?.nested);
			return;
		case "tuple": {
			const { elements } = column as ColumnTuple;
			for (let i = 0; i < elements.length; i++) updateWeakHash(elements[i]!, hash, (type as TupleType | undefined)?.elements[i]);
			return;
		}
		case "nullable": {
			const { nested, nulls } = column as ColumnNullable;
			const before = hash.slice();
			updateWeakHash(nested, hash, (type as NullableType | undefined)?.nested);
			for (let i = 0; i < hash.length; i++) if (nulls[i] !== 0) hash[i] = before[i]!;
			return;
		}
		case "low_cardinality": {
			const { dictionary, indexes } = column as ColumnLowCardinality;
			const inner = freshHashes(dictionary.size);
			updateWeakHash(dictionary, inner, (type as LowCardinalityType | undefined)?.nested);
			for (let i = 0; i < hash.length; i++) hash[i] = crc32cWords(hash[i]!, inner[indexes[i]!]!, 0);
			return;
		}
		case "const": {
			const { data } = column as ColumnConst;
			const inner = freshHashes(1);
			updateWeakHash(data, inner, type);
			for (let i = 0; i < hash.length; i++) hash[i] = crc32cWords(hash[i]!, inner[0]!, 0);
			return;
		}
		case "variant":
		case "dynamic":
			weakHashVariant(column as ColumnVariant, hash, type);
			return;
		case "aggregate_state":
			for (let i = 0; i < hash.length; i++) {
				const bytes = stateBytes(column as ColumnAggregateState, i, type);
				hash[i] = weakHashBytes(hash[i]!, bytes, 0, bytes.length);
			}
			return;
		case "nothing":
			return;
		default:
			throw new DbError("NOT_IMPLEMENTED", `updateWeakHash32 is not implemented for ${column.kind}`);
	}
}

function weakHashVariant(column: ColumnVariant, hash: Uint32Array, type: DataType | undefined): void {
	const { variants, discriminators, offsets, types } = column;
	const typeOf = (index: number) => (type as VariantType | undefined)?.variants?.find((variant) => variant.name === types[index]);
	const used = new Set(discriminators);
	if (used.size === 1 && !used.has(NULL_DISCRIMINATOR)) {
		// Rows of just one type are hashed like a plain column.
		const index = discriminators[0]!;
		updateWeakHash(variants[index]!.gather(offsets), hash, typeOf(index));
		return;
	}
	const inner: Uint32Array[] = variants.map((variant) => new Uint32Array(variant.size));
	for (const index of used) {
		if (index !== NULL_DISCRIMINATOR) updateWeakHash(variants[index]!, inner[index]!.fill(0xffffffff), typeOf(index));
	}
	for (let i = 0; i < hash.length; i++) {
		const index = discriminators[i]!;
		if (index !== NULL_DISCRIMINATOR) hash[i] = crc32cWords(hash[i]!, inner[index]![offsets[i]!]!, 0);
	}
}

/** `weak_hash32` of the rows of a column. */
export function weakHash(column: Column, type?: DataType): Uint32Array {
	const hash = freshHashes(column.size);
	updateWeakHash(column, hash, type);
	return hash;
}

/** Adds the value of one row to a SipHash so that rows with different values give different bytes. The type matters as above. */
export function updateSipHash(column: Column, row: number, hash: SipHash, type?: DataType): void {
	switch (column.kind) {
		case "u8":
		case "i8":
			hash.updateU8((column as ColumnVector).data[row] as number);
			return;
		case "u16":
		case "i16":
			hash.updateU16((column as ColumnVector).data[row] as number);
			return;
		case "u32":
		case "i32":
			hash.updateU32((column as ColumnVector).data[row] as number);
			return;
		case "f32":
			hash.updateF32((column as ColumnVector).data[row] as number);
			return;
		case "u64":
		case "i64":
		case "f64": {
			const { words } = column as ColumnVector;
			hash.updateWords(words[2 * row]!, words[2 * row + 1]!);
			return;
		}
		case "u128":
		case "i128":
		case "u256":
		case "i256": {
			const { data, words } = column as ColumnWide;
			for (let i = row * words; i < (row + 1) * words; i++) hash.updateU64(data[i]!);
			return;
		}
		case "string": {
			const { chars, offsets } = column as ColumnString;
			// strings end with a zero byte in Proton, which counts
			hash.updateWords(offsets[row + 1]! - offsets[row]! + 1, 0);
			hash.update(chars, offsets[row]!, offsets[row + 1]!);
			hash.updateU8(0);
			return;
		}
		case "fixed_string": {
			const { chars, width } = column as ColumnFixedString;
			hash.update(chars, row * width, (row + 1) * width);
			return;
		}
		case "array": {
			const { offsets, data } = column as ColumnArray;
			hash.updateWords(offsets[row + 1]! - offsets[row]!, 0);
			const nested = (type as ArrayType | undefined)?.nested;
			for (let i = offsets[row]!; i < offsets[row + 1]!; i++) updateSipHash(data, i, hash, nested);
			return;
		}
		case "map":
			updateSipHash((column as ColumnMap).nested, row, hash, (type as MapType | undefined)?.nested);
			return;
		case "tuple": {
			const { elements } = column as ColumnTuple;
			for (let i = 0; i < elements.length; i++) updateSipHash(elements[i]!, row, hash, (type as TupleType | undefined)?.elements[i]);
			return;
		}
		case "nullable": {
			const { nested, nulls } = column as ColumnNullable;
			hash.updateU8(nulls[row]!);
			if (nulls[row] === 0) updateSipHash(nested, row, hash, (type as NullableType | undefined)?.nested);
			return;
		}
		case "low_cardinality": {
			const { dictionary, indexes } = column as ColumnLowCardinality;
			updateSipHash(dictionary, indexes[row]!, hash, (type as LowCardinalityType | undefined)?.nested);
			return;
		}
		case "const":
			updateSipHash((column as ColumnConst).data, 0, hash, type);
			return;
		case "variant":
		case "dynamic": {
			const { variants, discriminators, offsets, types, kind } = column as ColumnVariant;
			const index = discriminators[row]!;
			if (index === NULL_DISCRIMINATOR) {
				hash.updateU8(NULL_DISCRIMINATOR);
				return;
			}
			if (kind === "dynamic") hash.updateText(types[index]!);
			else hash.updateU8(index);
			const inner = (type as VariantType | undefined)?.variants?.find((variant) => variant.name === types[index]);
			updateSipHash(variants[index]!, offsets[row]!, hash, inner);
			return;
		}
		case "object": {
			const paths = (type as JsonType | undefined)?.typedPaths;
			for (const [path, values] of (column as ColumnObject).typedPaths) updateSipHash(values, row, hash, paths?.get(path));
			for (const [path, values, at] of (column as ColumnObject).untypedAt(row)) {
				hash.updateText(path);
				updateSipHash(values, at, hash);
			}
			return;
		}
		case "aggregate_state":
			hash.update(stateBytes(column as ColumnAggregateState, row, type));
			return;
		case "nothing":
			return;
		default:
			throw new DbError("NOT_IMPLEMENTED", `updateHashWithValue is not implemented for ${column.kind}`);
	}
}
