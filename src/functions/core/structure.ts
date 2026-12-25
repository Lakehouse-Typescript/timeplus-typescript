import {
	type Column,
	type ColumnArray,
	ColumnConst,
	type ColumnLowCardinality,
	type ColumnMap,
	type ColumnNullable,
	type ColumnTuple,
	type ColumnVariant,
	type VectorKind,
} from "../../columns/index.ts";
import type { NameAndType } from "../../common/block.ts";
import {
	type DataType,
	isArray,
	isDateTime64,
	isDecimal,
	isLowCardinality,
	isMap,
	isNullable,
	isTuple,
	isVariant,
	parseType,
} from "../../types/index.ts";
import { kindName } from "./convert-numbers.ts";

/** What Proton says about the memory of columns, for `dump_column_structure` and `to_column_type_name`. */

/** The name of the memory of simple types: that of the C++ type of values. */
function simpleName(type: DataType): string {
	if (isDecimal(type) || isDateTime64(type) || type.id === "ipv4" || type.id === "uuid" || !("kind" in type)) return type.id;
	return kindName(type.kind as VectorKind);
}

/** The name of a kind of columns, such as `nullable(string)`. */
export function columnTypeName(type: DataType): string {
	if (isNullable(type)) return `nullable(${columnTypeName(type.nested)})`;
	if (isLowCardinality(type)) return "ColumnLowCardinality";
	if (isArray(type)) return `array(${columnTypeName(type.nested)})`;
	if (isTuple(type)) return `tuple(${type.elements.map(columnTypeName).join(", ")})`;
	if (isMap(type)) return `map(${columnTypeName(type.key)}, ${columnTypeName(type.value)})`;
	if (isVariant(type)) return `variant(${type.variants.map(columnTypeName).join(", ")})`;
	if (type.id === "dynamic") return `dynamic(max_types=${(type as DataType & { maxTypes: number }).maxTypes})`;
	return type.id === "fixed_string" ? type.name : simpleName(type);
}

const sized = (name: string, size: number, ...parts: readonly string[]) => `${name}(${[`size = ${size}`, ...parts].join(", ")})`;

/** Name, type and kind of a column of a block, as errors and plans show it. */
export function describeColumn({ name, type, constant }: NameAndType): string {
	return `${name} ${type.name} ${dumpStructure(constant ? new ColumnConst(constant, 0) : type.createColumn(), type)}`;
}

/** The kinds and sizes of a column and of all columns inside it. */
export function dumpStructure(column: Column, type: DataType): string {
	const { size } = column;
	if (column instanceof ColumnConst) return sized("const", size, dumpStructure(column.data, type));
	if (isNullable(type)) return sized("nullable", size, dumpStructure((column as ColumnNullable).nested, type.nested), sized("uint8", size));
	if (isArray(type)) return dumpArray(column as ColumnArray, type.nested);
	if (isMap(type)) return sized("map", size, dumpArray((column as ColumnMap).nested, type.nested.nested));
	if (isTuple(type)) {
		return sized("tuple", size, ...type.elements.map((element, i) => dumpStructure((column as ColumnTuple).elements[i]!, element)));
	}
	if (isLowCardinality(type)) return dumpDictionary(column as ColumnLowCardinality, type.nested);
	if (isVariant(type) || type.id === "dynamic") return dumpVariant(column as ColumnVariant, type);
	return sized(type.id === "fixed_string" ? type.id : simpleName(type), size);
}

function dumpArray(column: ColumnArray, element: DataType): string {
	const { offsets, data } = column.compact();
	return sized("array", column.size, sized("uint64", offsets.length - 1), dumpStructure(data, element));
}

/** The dictionary of Proton has all values once, and always the default one, and null if there can be one. */
function dumpDictionary(column: ColumnLowCardinality, element: DataType): string {
	const values = new Set<unknown>();
	const { dictionary } = column;
	for (let row = 0; row < dictionary.size; row++) if (!dictionary.isDefaultAt(row)) values.add(dictionary.get(row));
	const plain = isNullable(element) ? element.nested : element;
	values.delete(plain.defaultValue());
	const entries = values.size + (isNullable(element) ? 2 : 1);
	const width = entries <= 0xff ? "uint8" : entries <= 0xffff ? "uint16" : "uint32";
	return sized(
		"ColumnLowCardinality",
		column.size,
		sized(width, column.size),
		sized("ColumnUnique", entries, sized(simpleName(plain), entries)),
	);
}

function dumpVariant(column: ColumnVariant, type: DataType): string {
	const { size, types: names, discriminators, variants } = column;
	const counts = names.map((_, index) => {
		let count = 0;
		for (let row = 0; row < size; row++) if (discriminators[row] === index) count++;
		return count;
	});
	const parts = names.map((name, index) => dumpStructure(variants[index]!.slice(0, counts[index]!), parseType(name)));
	// A dynamic column has a place for values of further types.
	if (type.id === "dynamic") parts.push(sized("string", 0));
	const dump = sized("variant", size, sized("uint8", size), sized("uint64", size), ...parts);
	return type.id === "dynamic" ? sized("dynamic", size, dump) : dump;
}
