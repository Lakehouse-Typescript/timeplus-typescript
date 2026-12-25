import {
	type Column,
	ColumnAggregateState,
	ColumnArray,
	ColumnConst,
	ColumnFixedString,
	ColumnLowCardinality,
	ColumnMap,
	ColumnNullable,
	ColumnString,
	ColumnTuple,
	ColumnVariant,
	ColumnVector,
	ColumnWide,
	vectorWidth,
} from "../../columns/index.ts";
import { stringToBytes } from "../../common/bstr.ts";
import { sipHash128 } from "../../common/hash/index.ts";
import type { SubstreamPath } from "../../serialization/serialization.ts";
import { type DataType, isArray, isLowCardinality, isMap, isNullable, isTuple, isVariant, TupleType } from "../../types/index.ts";
import { escapeFileName } from "../file-name.ts";

/** The part of a name before the first dot, as in `nested.column`; the whole name if there is none. */
export function nestedName(name: string): string {
	const dot = name.indexOf(".");
	return dot <= 0 || dot + 1 === name.length ? name : name.slice(0, dot);
}

/** True for the lengths of an array that is a column itself. Columns `n.a` and `n.b` share them. */
const isOffsets = (path: SubstreamPath): boolean => path.length === 1 && path[0]!.kind === "array_sizes";

/** The name of the file with a stream of a column, without its extension. */
export function streamFileName(column: string, path: SubstreamPath): string {
	let name = escapeFileName(isOffsets(path) ? nestedName(column) : column);
	let level = 0;
	for (const step of path) {
		switch (step.kind) {
			case "null_map":
				name += ".null";
				break;
			case "array_sizes":
				name += `.size${level}`;
				break;
			case "array_elements":
				level++;
				break;
			case "dictionary_keys":
				name += ".dict";
				break;
			case "sparse_offsets":
				name += ".sparse.idx";
				break;
			case "tuple_element":
				name += escapeFileName(`.${step.name}`);
				break;
			case "variant_discriminators":
				name += ".variant_discr";
				break;
			case "variant_offsets":
				name += ".variant_offsets";
				break;
			case "variant_element":
				name += `.${step.name}`;
				break;
			case "dynamic_structure":
				name += ".dynamic_structure";
				break;
			case "object_structure":
				name += ".object_structure";
				break;
			case "object_shared_data":
				name += ".object_shared_data";
				break;
			case "object_typed_path":
			case "object_dynamic_path":
				name += `.${escapeFileName(step.name!)}`;
				break;
		}
	}
	return name;
}

/** True for types whose streams depend on the values, such as `json`. */
export function hasDynamicStreams(type: DataType): boolean {
	if (type.id === "json" || type.id === "dynamic") return true;
	if (isArray(type) || isNullable(type) || isLowCardinality(type)) return hasDynamicStreams(type.nested);
	if (isMap(type)) return hasDynamicStreams(type.key) || hasDynamicStreams(type.value);
	if (isTuple(type)) return type.elements.some(hasDynamicStreams);
	return isVariant(type) && type.variants.some(hasDynamicStreams);
}

/** What the files of a stream are called if its name is too long. */
export const hashedName = (name: string): string => sipHash128(stringToBytes(name)).toString(16).padStart(32, "0");

/** False for streams that say how values are put together. Codecs that look at the type of values are not for them. */
export const holdsValues = (path: SubstreamPath): boolean =>
	!path.some(({ kind }) => kind === "null_map" || kind === "array_sizes" || kind === "dictionary_indexes" || kind === "sparse_offsets");

/** The type of the values in a stream; undefined where the type of the column does not say. */
export function typeOfStream(type: DataType, path: SubstreamPath): DataType | undefined {
	let current: DataType | undefined = type;
	for (const { kind, name } of path) {
		if (!current) return undefined;
		if (isMap(current)) current = new TupleType([current.key, current.value], ["keys", "values"]);
		if (kind === "array_elements" && isArray(current)) current = current.nested;
		else if (kind === "nullable_elements" && isNullable(current)) current = current.nested;
		else if (kind === "tuple_element") {
			if (isArray(current)) current = current.nested;
			if (isTuple(current)) current = current.elements[current.names.indexOf(name!)];
		} else if (kind === "dictionary_keys" && isLowCardinality(current)) {
			current = isNullable(current.nested) ? current.nested.nested : current.nested;
		} else if (kind === "variant_element" && isVariant(current)) current = current.variants.find((variant) => variant.name === name);
		else if (kind.startsWith("object_") || kind.startsWith("dynamic_")) current = undefined;
	}
	return current;
}

/** The size in memory that Proton counts for a column. The size of granules depends on it. */
export function memorySize(column: Column): number {
	if (column instanceof ColumnVector) return column.size * vectorWidth[column.kind];
	if (column instanceof ColumnString) return column.offsets[column.size]! - column.offsets[0]! + 9 * column.size;
	if (column instanceof ColumnNullable) return memorySize(column.nested) + column.size;
	if (column instanceof ColumnLowCardinality) {
		const entries = column.dictionary.size;
		return memorySize(column.dictionary) + column.size * (entries < 256 ? 1 : entries < 65536 ? 2 : 4);
	}
	if (column instanceof ColumnWide) return column.size * vectorWidth[column.kind];
	if (column instanceof ColumnFixedString) return column.size * column.width;
	if (column instanceof ColumnArray) {
		const start = column.offsets[0]!;
		const end = column.offsets[column.size]!;
		return memorySize(column.data.slice(start, end)) + 8 * column.size;
	}
	if (column instanceof ColumnMap) return memorySize(column.nested);
	if (column instanceof ColumnTuple) return column.elements.reduce((total, element) => total + memorySize(element), 0);
	if (column instanceof ColumnVariant) return column.variants.reduce((total, variant) => total + memorySize(variant), 9 * column.size);
	if (column instanceof ColumnConst) return memorySize(column.data);
	if (column instanceof ColumnAggregateState) return 8 * column.size;
	return column.byteSize();
}
