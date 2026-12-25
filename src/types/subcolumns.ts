import {
	type Column,
	ColumnArray,
	ColumnLowCardinality,
	type ColumnMap,
	ColumnNullable,
	ColumnObject,
	ColumnTuple,
	type ColumnVariant,
	ColumnVector,
	StringBuilder,
} from "../columns/index.ts";
import type { ByteString } from "../common/bstr.ts";
import { DbError } from "../common/errors.ts";
import {
	ArrayType,
	type DataType,
	DynamicType,
	isArray,
	isLowCardinality,
	isMap,
	isNullable,
	isTuple,
	isVariant,
	JsonType,
	LowCardinalityType,
	NullableType,
	parseType,
	TupleType,
	types,
} from "./index.ts";

/** A type together with the way to get its values out of a column of another type. */
interface Extraction {
	readonly type: DataType;
	extract(column: Column): Column;
}

/** A part of a column that can be read alone, such as `a.size0` or `t.name`. */
export interface Subcolumn extends Extraction {
	/** What stands behind the dot. */
	readonly name: string;
}

/** A part that the type tells. */
interface Part {
	readonly name: string;
	/** The type of the part itself, without what the types around it add to it. */
	readonly inner: DataType;
	/** Puts something that is taken from the part into the place that it has in the whole column. */
	place(taken: Extraction): Extraction;
}

const whole = (type: DataType): Extraction => ({ type, extract: (column) => column });

/** First `first`, and then what `taken` does. */
function after(first: (column: Column) => Column, taken: Extraction): Extraction {
	return { type: taken.type, extract: (column) => taken.extract(first(column)) };
}

/** A part of a part. */
function within(parts: Iterable<Part>, prefix: string, place: Part["place"]): Part[] {
	return Array.from(parts, (part) => ({ name: prefix + part.name, inner: part.inner, place: (taken) => place(part.place(taken)) }));
}

function sizes(column: Column): Column {
	const { offsets } = column.full() as ColumnArray;
	const result = new BigUint64Array(offsets.length - 1);
	for (let row = 0; row < result.length; row++) result[row] = BigInt(offsets[row + 1]! - offsets[row]!);
	return new ColumnVector("u64", result);
}

function nullsOf(column: Column): Column {
	const { nulls, size } = column.full() as ColumnNullable;
	return new ColumnVector("u8", nulls.subarray(0, size));
}

const sharedDataType = new ArrayType(new TupleType([types.string, types.string], ["paths", "values"]));

/** Lists the parts of a type in the order of Proton. `level` counts the arrays around it. */
function partsOf(type: DataType, level: number): Part[] {
	if (isNullable(type)) {
		const nulls: Part = { name: "null", inner: types.uint8, place: (taken) => after(nullsOf, taken) };
		return [nulls, ...within(partsOf(type.nested, level), "", inNullable)];
	}
	if (isArray(type)) {
		const count: Part = { name: `size${level}`, inner: types.uint64, place: (taken) => after(sizes, taken) };
		return [count, ...within(partsOf(type.nested, level + 1), "", inArray)];
	}
	if (isTuple(type)) {
		return type.elements.flatMap((element, i) => {
			const place: Part["place"] = (taken) => after((column) => (column.full() as ColumnTuple).elements[i]!, taken);
			return withParts(type.names[i]!, element, level, place);
		});
	}
	if (isMap(type)) return within(partsOf(type.nested, level), "", (taken) => after(entriesOf, taken));
	if (isVariant(type)) {
		const elements = type.variants.flatMap((variant) => withParts(variant.name, variant, level, (taken) => inVariant(taken, variant)));
		const nulls = type.variants.map(
			({ name }): Part => ({ name: `${name}.null`, inner: types.uint8, place: (taken) => after(variantNulls(name), taken) }),
		);
		return [...elements, ...nulls];
	}
	if (type instanceof JsonType) {
		const typed = Array.from(type.typedPaths, ([path, inner]) =>
			withParts(path, inner, level, (taken) => after((column) => (column.full() as ColumnObject).typedPaths.get(path)!, taken)),
		);
		const sharedData = (column: Column): Column => (column.full() as ColumnObject).sharedData;
		return [...typed.flat(), ...within(partsOf(sharedDataType, level), "object_shared_data.", (taken) => after(sharedData, taken))];
	}
	return [];
}

/** A named part and all of its own parts. */
function withParts(name: string, inner: DataType, level: number, place: Part["place"]): Part[] {
	return [{ name, inner, place }, ...within(partsOf(inner, level), `${name}.`, place)];
}

const entriesOf = (column: Column): Column => (column.full() as ColumnMap).nested;

/** Something taken from the elements of an array. */
function inArray(taken: Extraction): Extraction {
	return {
		type: new ArrayType(taken.type),
		extract(column) {
			const { data, offsets } = column.full() as ColumnArray;
			return new ColumnArray(offsets, taken.extract(data));
		},
	};
}

/** Something taken from the values of a nullable column: null where that is null, if that is possible. */
function inNullable(taken: Extraction): Extraction {
	const type = taken.type.canBeNullable ? withNull(taken.type) : taken.type;
	return {
		type,
		extract(column) {
			const { nested, nulls, size } = column.full() as ColumnNullable;
			const values = taken.extract(nested);
			return type === taken.type ? values : new ColumnNullable(values, nulls.subarray(0, size));
		},
	};
}

/** Something taken from one of the types of a variant: null or the default value in rows of other types. */
function inVariant(taken: Extraction, variant: DataType): Extraction {
	const type = variant.canBeNullable || isLowCardinality(variant) ? withNull(taken.type) : taken.type;
	return {
		type,
		extract(column) {
			const source = column.full() as ColumnVariant;
			const { variants, discriminators, offsets } = source;
			const index = placeOf(source, variant.name);
			const rows = new Int32Array(discriminators.length).fill(-1);
			if (index < 0) return type.createColumn().gather(rows);
			for (let row = 0; row < rows.length; row++) if (discriminators[row] === index) rows[row] = offsets[row]!;
			return addNull(taken.extract(variants[index]!), taken.type, type).gather(rows);
		},
	};
}

/** The number of a type of a variant or dynamic column, or -1. One with a place of its own hides one in the shared data. */
function placeOf({ types: names, shared }: ColumnVariant, name: string): number {
	const own = names.findIndex((other, i) => other === name && !shared.has(i));
	return own < 0 ? names.indexOf(name) : own;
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

/** Gives 1 for the rows that are not of the type with this name. */
function variantNulls(name: string): (column: Column) => Column {
	return (column) => {
		const source = column.full() as ColumnVariant;
		const index = placeOf(source, name);
		const nulls = new Uint8Array(source.size);
		for (let row = 0; row < nulls.length; row++) nulls[row] = source.discriminators[row] === index ? 0 : 1;
		return new ColumnVector("u8", nulls);
	};
}

// Parts that depend on the values

/** True if any name can be asked for behind the dot. */
function takesAnyName(type: DataType): boolean {
	if (type instanceof JsonType || type instanceof DynamicType) return true;
	if (isArray(type)) return takesAnyName(type.nested);
	return isNullable(type) && hasDynamicSubcolumns(type.nested);
}

/** Finds a part by name. If that is not possible, throws if `strict`. */
function find(type: DataType, name: string, strict: boolean): Extraction | undefined {
	const found = staticParts(type).reduce<Extraction | undefined>((last, { name: known, inner, place }) => {
		if (known === name) return place(whole(inner));
		if (!name.startsWith(`${known}.`) || !takesAnyName(inner)) return last;
		const rest = findByAnyName(inner, name.slice(known.length + 1), false);
		return rest ? place(rest) : last;
	}, undefined);
	if (found) return found;
	if (takesAnyName(type)) return findByAnyName(type, name, strict);
	if (strict) throw new DbError("ILLEGAL_COLUMN", `There is no subcolumn ${name} in type ${type.name}`);
	return undefined;
}

function findByAnyName(type: DataType, name: string, strict: boolean): Extraction | undefined {
	if (isArray(type) || isNullable(type)) {
		const found = find(type.nested, name, strict);
		return found && (isArray(type) ? inArray(found) : inNullable(found));
	}
	return type instanceof JsonType ? findPath(type, name, strict) : findType(name, strict);
}

/** The values of one type of a dynamic column, `int64`, or a part of them, as `array(int8).size0`. */
function findType(name: string, strict: boolean): Extraction | undefined {
	const dot = /^(?:`(?:\\.|[^`\\])*(?:`|$)|\\.|[^`.\\])*/s.exec(name)![0].length;
	const typeName = name.slice(0, dot);
	const rest = name.slice(dot + 1);
	const type = tryParseType(typeName);
	if (!type) {
		if (strict) throw new DbError("ILLEGAL_COLUMN", `Dynamic type doesn't have subcolumn '${typeName}'`);
		return undefined;
	}
	if (rest === "null") return after(variantNulls(type.name), whole(types.uint8));
	const found = rest === "" ? whole(type) : find(type, rest, strict);
	return found && inVariant(found, type);
}

function tryParseType(name: string): DataType | undefined {
	try {
		return parseType(name);
	} catch (error) {
		if (error instanceof DbError) return undefined;
		throw error;
	}
}

/** Reads a name in backquotes, and gives it and where it ends. */
function readBackquoted(text: string, start: number): { name: string; end: number } | undefined {
	const match = /`((?:\\.|[^`\\])*)`/sy;
	match.lastIndex = start;
	const found = match.exec(text);
	return found ? { name: found[1]!.replace(/\\(.)/gs, "$1"), end: match.lastIndex } : undefined;
}

/** A path of a json column: `a.b`, or `^a.b` for all that is below, or with a type as in "a.b.:`int64`.null". */
function findPath(type: JsonType, name: string, strict: boolean): Extraction | undefined {
	const quoted = name.startsWith("^") ? readBackquoted(name, 1) : undefined;
	if (quoted) return subObject(type, `${quoted.name}${name.slice(quoted.end)}.`);
	let path = name;
	let rest = "";
	const colon = name.indexOf(".:`");
	const asked = colon < 0 ? undefined : readBackquoted(name, colon + 2);
	if (asked) {
		path = name.slice(0, colon);
		rest = asked.name.replace(/json(?!\()/g, () => type.nestedObjects.name) + name.slice(asked.end);
	}
	const typed = type.typedPaths.get(path);
	const inner = typed ?? new DynamicType(type.maxTypes);
	const found = rest === "" ? whole(inner) : find(inner, rest, strict);
	if (!found) return undefined;
	return after((column) => {
		const object = column.full() as ColumnObject;
		return typed ? object.typedPaths.get(path)! : object.dynamicPath(path);
	}, found);
}

/** All paths that start with a prefix, without it. */
function subObject(type: JsonType, prefix: string): Extraction {
	const cut = <T>(paths: ReadonlyMap<ByteString, T>): [ByteString, T][] =>
		[...paths].filter(([path]) => path.startsWith(prefix)).map(([path, value]) => [path.slice(prefix.length), value]);
	const { skipPaths, skipPatterns, maxPaths, maxTypes } = type;
	return {
		type: new JsonType({ typedPaths: cut(type.typedPaths), skipPaths, skipPatterns, maxPaths, maxTypes }),
		extract(column) {
			const object = column.full() as ColumnObject;
			const { sharedData, sharedPaths, sharedValues } = object;
			const paths = new StringBuilder();
			const values = new StringBuilder();
			const offsets = new Uint32Array(object.size + 1);
			for (let row = 0; row < object.size; row++) {
				const end = sharedData.offsets[row + 1]!;
				for (let i = object.findShared(prefix, row); i < end; i++) {
					const path = sharedPaths.get(i);
					if (!path.startsWith(prefix)) break;
					paths.append(path.slice(prefix.length));
					values.appendFrom(sharedValues, i);
				}
				offsets[row + 1] = paths.size;
			}
			const shared = new ColumnArray(offsets, new ColumnTuple([paths.finish(), values.finish()]));
			return new ColumnObject(cut(object.typedPaths), cut(object.dynamicPaths), shared, object.limits);
		},
	};
}

// What others use

interface Known {
	readonly parts: readonly Part[];
	list?: readonly Subcolumn[];
}

const known = new WeakMap<DataType, Known>();

function knownOf(type: DataType): Known {
	let entry = known.get(type);
	if (!entry) {
		entry = { parts: partsOf(type, 0) };
		known.set(type, entry);
	}
	return entry;
}

const staticParts = (type: DataType): readonly Part[] => knownOf(type).parts;

/** All parts that can be told from the type alone. */
export function subcolumnsOf(type: DataType): readonly Subcolumn[] {
	const entry = knownOf(type);
	entry.list ??= entry.parts.map(({ name, inner, place }) => ({ name, ...place(whole(inner)) }));
	return entry.list;
}

/** Finds a part by its name; also one that depends on the values, as with `dynamic` and `json`. */
export function findSubcolumn(type: DataType, name: string): Subcolumn | undefined {
	const found = find(type, name, false);
	return found && { name, ...found };
}

/** The type has parts that only its values tell. */
export function hasDynamicSubcolumns(type: DataType): boolean {
	return takesAnyName(type) || staticParts(type).some(({ inner }) => takesAnyName(inner));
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
	return { name, ...find(type, name, true)! };
}
