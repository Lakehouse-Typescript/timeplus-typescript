import {
	type Column,
	ColumnArray,
	ColumnLowCardinality,
	type ColumnMap,
	ColumnNullable,
	type ColumnTuple,
	type ColumnVariant,
	ColumnVector,
} from "../columns/index.ts";
import { DbError } from "../common/errors.ts";
import {
	ArrayType,
	type DataType,
	isArray,
	isLowCardinality,
	isMap,
	isNullable,
	isTuple,
	isVariant,
	LowCardinalityType,
	NullableType,
	types,
} from "./index.ts";

/** A part of a column that can be read alone, such as `a.size0` or `t.name`. */
export interface Subcolumn {
	/** What stands behind the dot. */
	readonly name: string;
	readonly type: DataType;
	/** Takes the part out of a column of the whole type. */
	extract(column: Column): Column;
}

function sizes(column: Column): Column {
	const { offsets } = column.full() as ColumnArray;
	const result = new BigUint64Array(offsets.length - 1);
	for (let row = 0; row < result.length; row++) result[row] = BigInt(offsets[row + 1]! - offsets[row]!);
	return new ColumnVector("u64", result);
}

/** A part of a column before what stands around it is known: its type and values are those of the innermost column. */
interface Part extends Subcolumn {
	/** The type without what the types around it add, which tells whether it has parts of its own. */
	readonly inner: DataType;
}

/** Goes through the parts of a type in the order of Proton. `level` counts the arrays around it. */
function* walk(type: DataType, level: number): Iterable<Part> {
	if (isNullable(type)) {
		const extract = (column: Column): Column => new ColumnVector("u8", (column.full() as ColumnNullable).nulls);
		yield { name: "null", type: types.uint8, inner: types.uint8, extract };
	} else if (isArray(type)) {
		yield { name: `size${level}`, type: types.uint64, inner: types.uint64, extract: sizes };
		for (const part of walk(type.nested, level + 1)) yield inArray(part);
	} else if (isTuple(type)) {
		for (let i = 0; i < type.elements.length; i++) {
			const element = type.elements[i]!;
			const name = type.names[i]!;
			const extract = (column: Column): Column => (column.full() as ColumnTuple).elements[i]!;
			yield { name, type: element, inner: element, extract };
			for (const part of walk(element, level)) {
				yield { ...part, name: `${name}.${part.name}`, extract: (column) => part.extract(extract(column)) };
			}
		}
	} else if (isMap(type)) {
		for (const part of walk(type.nested, level)) {
			yield { ...part, extract: (column) => part.extract((column.full() as ColumnMap).nested) };
		}
	} else if (isVariant(type)) {
		for (const variant of type.variants) {
			yield inVariant({ name: variant.name, type: variant, inner: variant, extract: (column) => column }, variant);
			for (const part of walk(variant, level)) yield inVariant({ ...part, name: `${variant.name}.${part.name}` }, variant);
		}
		for (const { name } of type.variants) {
			const extract = (column: Column): Column => variantNulls(column.full() as ColumnVariant, name);
			yield { name: `${name}.null`, type: types.uint8, inner: types.uint8, extract };
		}
	}
}

/** The part of the elements of an array. */
function inArray(part: Part): Part {
	return {
		...part,
		type: new ArrayType(part.type),
		extract(column) {
			const { data, offsets } = column.full() as ColumnArray;
			return new ColumnArray(offsets, part.extract(data));
		},
	};
}

/** The part of one of the types of a variant: null or the default value in rows of other types. */
function inVariant(part: Part, variant: DataType): Part {
	const type = variant.canBeNullable || isLowCardinality(variant) ? withNull(part.type) : part.type;
	return {
		...part,
		type,
		extract(column) {
			const { types: names, variants, discriminators, offsets } = column.full() as ColumnVariant;
			const index = names.indexOf(variant.name);
			const rows = new Int32Array(discriminators.length).fill(-1);
			if (index < 0) return type.createColumn().gather(rows);
			for (let row = 0; row < rows.length; row++) if (discriminators[row] === index) rows[row] = offsets[row]!;
			return addNull(part.extract(variants[index]!), part.type, type).gather(rows);
		},
	};
}

/** The type that also takes null, if there is one. */
export function withNull(type: DataType): DataType {
	if (isLowCardinality(type)) return type.nested.canBeNullable ? new LowCardinalityType(new NullableType(type.nested)) : type;
	return type.canBeNullable ? new NullableType(type) : type;
}

function addNull(column: Column, from: DataType, to: DataType): Column {
	if (from === to || from.name === to.name) return column;
	if (to instanceof NullableType) return new ColumnNullable(column, new Uint8Array(column.size));
	const { dictionary, indexes } = column as ColumnLowCardinality;
	return new ColumnLowCardinality(new ColumnNullable(dictionary, new Uint8Array(dictionary.size)), indexes);
}

/** 1 for the rows that are not of the type with this name. */
function variantNulls({ types: names, discriminators }: ColumnVariant, name: string): Column {
	const index = names.indexOf(name);
	const nulls = new Uint8Array(discriminators.length);
	for (let row = 0; row < nulls.length; row++) nulls[row] = discriminators[row] === index ? 0 : 1;
	return new ColumnVector("u8", nulls);
}

const known = new WeakMap<DataType, readonly Subcolumn[]>();

/** All parts that can be told from the type alone. */
export function subcolumnsOf(type: DataType): readonly Subcolumn[] {
	let list = known.get(type);
	if (!list) {
		list = [...walk(type, 0)];
		known.set(type, list);
	}
	return list;
}

/** Finds a part by its name; also one that depends on the values, as with `dynamic` and `json`. */
export function findSubcolumn(type: DataType, name: string): Subcolumn | undefined {
	return subcolumnsOf(type).findLast((subcolumn) => subcolumn.name === name);
}

/** The type has parts that only its values tell. */
export function hasDynamicSubcolumns(_type: DataType): boolean {
	return false;
}

/** Splits `a.b.size0` into a column of `columns` and one of its parts. */
export function resolveSubcolumn<T extends { readonly type: DataType }>(
	columns: { get(name: string): T | undefined },
	name: string,
): { readonly column: T; readonly columnName: string; readonly part: Subcolumn } | undefined {
	for (let dot = name.indexOf("."); dot > 0; dot = name.indexOf(".", dot + 1)) {
		const columnName = name.slice(0, dot);
		const column = columns.get(columnName);
		const part = column && findSubcolumn(column.type, name.slice(dot + 1));
		if (part) return { column, columnName, part };
	}
	return undefined;
}

/** Like {@link findSubcolumn}, but throws if there is no such part. */
export function getSubcolumn(type: DataType, name: string): Subcolumn {
	const found = findSubcolumn(type, name);
	if (!found) throw new DbError("ILLEGAL_COLUMN", `There is no subcolumn ${name} in type ${type.name}`);
	return found;
}
