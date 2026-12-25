/** Functions that tell how large values are, and the names of partitions that values belong to. */
import type { AggregateFunctionType } from "../../aggregates/aggregate-function.ts";
import {
	type Column,
	type ColumnArray,
	type ColumnLowCardinality,
	type ColumnMap,
	type ColumnNullable,
	type ColumnObject,
	type ColumnString,
	type ColumnTuple,
	type ColumnVariant,
	NULL_DISCRIMINATOR,
	VariantValue,
} from "../../columns/index.ts";
import { ByteWriter } from "../../common/bytes.ts";
import { DbError } from "../../common/errors.ts";
import { sharedDataSettings, writeDynamicValue } from "../../serialization/dynamic.ts";
import { formatSettingsFrom, getSerialization, serializationOf } from "../../serialization/index.ts";
import { partitionId } from "../../storage/mergetree/partition.ts";
import { type DataType, isLowCardinality, isNullable, isTuple, parseType, types } from "../../types/index.ts";
import { maximumSize } from "../../types/memory-size.ts";
import { register } from "../core/define.ts";
import { TextWriter, toUint64 } from "../text/texts.ts";
import { stringToBytes } from "../../common/bstr.ts";
import { stateSize } from "./state-sizes.ts";

/** Bytes of a place in a column of texts, arrays or variants. */
const OFFSET = 8;

/** Bytes that the value of a row takes in the memory of Proton. */
type SizeOfRow = (row: number) => number;

function sizesOf(column: Column, type: DataType): SizeOfRow {
	const fixed = maximumSize(type);
	if (fixed !== undefined) return () => fixed;
	switch (column.kind) {
		case "string": {
			const { offsets } = column as ColumnString;
			return (row) => offsets[row + 1]! - offsets[row]! + 1 + OFFSET;
		}
		case "nullable": {
			const nested = sizesOf((column as ColumnNullable).nested, withoutNullable(type));
			return (row) => 1 + nested(row);
		}
		case "low_cardinality": {
			const { dictionary, indexes } = column as ColumnLowCardinality;
			const entries = sizesOf(dictionary, isLowCardinality(type) ? type.nested : type);
			return (row) => entries(indexes[row]!);
		}
		case "map": {
			const { key, value } = type as DataType & { key: DataType; value: DataType };
			const { offsets, data } = (column as ColumnMap).nested;
			return elementSizes(offsets, together(data as ColumnTuple, [key, value]));
		}
		case "array": {
			const { offsets, data } = column as ColumnArray;
			return elementSizes(offsets, sizesOf(data, (type as DataType & { nested: DataType }).nested));
		}
		case "tuple":
			return together(column as ColumnTuple, isTuple(type) ? type.elements : []);
		case "variant":
		case "dynamic":
			return variantSizes(column as ColumnVariant);
		case "object":
			return objectSizes(column as ColumnObject, type);
		case "aggregate_state": {
			const size = OFFSET + stateSize((type as AggregateFunctionType).function.name);
			return () => size;
		}
		default:
			throw new DbError("LOGICAL_ERROR", `The size of values of type ${type.name} is not known`);
	}
}

const withoutNullable = (type: DataType) => (isNullable(type) ? type.nested : type);

function elementSizes(offsets: Uint32Array, elements: SizeOfRow): SizeOfRow {
	return (row) => {
		let size = OFFSET;
		for (let i = offsets[row]!; i < offsets[row + 1]!; i++) size += elements(i);
		return size;
	};
}

function sumOf(parts: readonly SizeOfRow[]): SizeOfRow {
	return (row) => {
		let size = 0;
		for (const part of parts) size += part(row);
		return size;
	};
}

const together = ({ elements }: ColumnTuple, elementTypes: readonly DataType[]) =>
	sumOf(elements.map((element, i) => sizesOf(element, elementTypes[i]!)));

function variantSizes(column: ColumnVariant): SizeOfRow {
	const { variants, discriminators, offsets, shared } = column;
	// Types in the shared data are there as texts, together with the name of the type.
	const sizes = column.types.map((name, i) => (shared.has(i) ? undefined : sizesOf(variants[i]!, parseType(name))));
	const bytes = new ByteWriter();
	const sharedSize = (row: number) => {
		bytes.clear();
		writeDynamicValue(column, row, bytes, sharedDataSettings(), serializationOf);
		return bytes.length + 1 + OFFSET;
	};
	return (row) => {
		const variant = discriminators[row]!;
		if (variant === NULL_DISCRIMINATOR) return 1 + OFFSET;
		return 1 + OFFSET + (sizes[variant]?.(offsets[row]!) ?? sharedSize(row));
	};
}

function objectSizes({ typedPaths, dynamicPaths, sharedData }: ColumnObject, type: DataType): SizeOfRow {
	const { typedPaths: pathTypes } = type as DataType & { typedPaths: ReadonlyMap<string, DataType> };
	const texts = [types.string, types.string];
	return sumOf([
		...[...typedPaths].map(([path, column]) => sizesOf(column, pathTypes.get(path)!)),
		...[...dynamicPaths.values()].map(variantSizes),
		elementSizes(sharedData.offsets, together(sharedData.data as ColumnTuple, texts)),
	]);
}

/** Numbers and other values without parts, whose size is known without looking at them. */
const hasOneSize = (type: DataType): boolean =>
	isLowCardinality(type)
		? type.nested.id !== "fixed_string" && hasOneSize(type.nested)
		: !isNullable(type) && !isTuple(type) && type.id !== "nothing" && maximumSize(type) !== undefined;

const totalSize = (args: readonly { type: DataType }[]) => args.reduce((sum, { type }) => sum + maximumSize(type)!, 0);

register(
	{
		name: "byte_size",
		ownNulls: true,
		ownLowCardinality: true,
		ownDynamic: true,
		foldable: false,
		returnType: () => types.uint64,
		constantResult: (args, type) => (args.every((arg) => hasOneSize(arg.type)) ? type.constant(BigInt(totalSize(args)), 1) : undefined),
		execute(args, _type, rows) {
			const sizes = sumOf(args.map(({ column, type }) => (column.isConst ? constantSize(column, type) : sizesOf(column, type))));
			return toUint64(Float64Array.from({ length: rows }, (_, row) => sizes(row)));
		},
	},
	{
		name: "block_serialized_size",
		ownNulls: true,
		ownDynamic: true,
		ownConstants: true,
		foldable: false,
		returnType: () => types.uint64,
		execute(args, _type, rows, { settings }) {
			const output = new ByteWriter();
			const options = { stream: () => output, format: formatSettingsFrom(settings), native: false, singleDictionary: true };
			for (const { column, type } of args) {
				const serialization = getSerialization(type);
				const values = column.full();
				const state = serialization.writePrefix(values, [], options);
				serialization.writeBulk(values, 0, rows, [], options, state);
				serialization.writeSuffix([], options, state);
			}
			return toUint64(new Float64Array(rows).fill(output.length));
		},
	},
	{
		name: "partition_id",
		injective: true,
		returnType(args) {
			if (args.length > 0) return types.string;
			throw new DbError("NUMBER_OF_ARGUMENTS_DOESNT_MATCH", "Function partition_id requires at least one argument.");
		},
		execute(args, _type, rows) {
			const plainTypes = args.map(({ type }) => type);
			const out = new TextWriter(rows, rows * 32);
			for (let row = 0; row < rows; row++) {
				const values = args.map(({ column }) => column.get(row));
				const innerTypes = values.map((value, i) => (value instanceof VariantValue ? parseType(value.type) : plainTypes[i]!));
				const innerValues = values.map((value) => (value instanceof VariantValue ? value.value : value));
				out.add(stringToBytes(partitionId(innerValues, innerTypes)));
				out.endRow();
			}
			return out.finish();
		},
	},
);

function constantSize(column: Column, type: DataType): SizeOfRow {
	if (column.size === 0) return () => 0;
	const size = sizesOf(column.slice(0, 1).full(), type)(0);
	return () => size;
}
