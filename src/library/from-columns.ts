import type {
	Column,
	ColumnArray,
	ColumnLowCardinality,
	ColumnMap,
	ColumnNullable,
	ColumnObject,
	ColumnTuple,
	ColumnVariant,
	ColumnVector,
} from "../columns/index.ts";
import { type ByteString, decodeUtf8, stringToBytes } from "../common/bstr.ts";
import { ByteWriter } from "../common/bytes.ts";
import { Settings } from "../common/settings.ts";
import { formatSettingsFrom, getSerialization } from "../serialization/index.ts";
import {
	type ArrayType,
	type DataType,
	type DateTime64Type,
	type EnumType,
	type JsonType,
	type LowCardinalityType,
	type MapType,
	type NullableType,
	parseType,
	type TupleType,
	type VariantType,
} from "../types/index.ts";

/** What some types become in JavaScript. */
export interface ValueOptions {
	/** Integers of 64 bits and more, and intervals; `"bigint"` if left out. A number is rounded if it is beyond 2^53. */
	readonly int64?: "bigint" | "number";
	/** `"string"` if left out, which keeps all digits. */
	readonly decimal?: "string" | "number";
	/** `datetime` and `datetime64`; `"date"` if left out, which is exact to the millisecond. A string has all digits. */
	readonly datetime?: "date" | "string";
	/** `string` and `fixed_string`; `"text"` if left out. Bytes keep what is not UTF-8. */
	readonly string?: "text" | "bytes";
}

const textSettings = formatSettingsFrom(new Settings());
const DAY = 86_400_000;

/** One value for each row. */
type Values = unknown[];

function each(size: number, valueOf: (row: number) => unknown): Values {
	const values: Values = new Array(size);
	for (let row = 0; row < size; row++) values[row] = valueOf(row);
	return values;
}

/** The text of each row, as in a string made of it. */
function texts(column: Column, type: DataType): string[] {
	const serialization = getSerialization(type);
	const output = new ByteWriter(64);
	return each(column.size, (row) => {
		output.clear();
		serialization.writeText("plain", column, row, output, textSettings);
		return decodeUtf8(output.toString());
	}) as string[];
}

function integers(column: Column, how: ValueOptions["int64"] | "either"): Values {
	return each(column.size, (row) => {
		const value = column.get(row);
		if (typeof value !== "bigint" || how === "bigint" || how === undefined) return value;
		const number = Number(value);
		return how === "number" || Number.isSafeInteger(number) ? number : value;
	});
}

function dates(column: Column, { scale }: DateTime64Type): Values {
	const { data, words } = column as ColumnVector;
	const [up, down] = [10 ** Math.max(3 - scale, 0), 10 ** Math.max(scale - 3, 0)];
	return each(column.size, (row) => {
		const time = words[2 * row + 1]! * 2 ** 32 + (words[2 * row]! >>> 0);
		if (Number.isSafeInteger(time)) return new Date(down === 1 ? time * up : Math.floor(time / down));
		// Rounds down, also before 1970.
		const exact = data[row] as bigint;
		const rest = ((exact % BigInt(down)) + BigInt(down)) % BigInt(down);
		return new Date(Number((exact - rest) / BigInt(down)) * up);
	});
}

/** Sets a property whatever its name is. */
function setMember(object: Record<string, unknown>, name: string, value: unknown): void {
	if (name === "__proto__") Object.defineProperty(object, name, { value, enumerable: true, configurable: true, writable: true });
	else object[name] = value;
}

type ObjectMaker = (columns: readonly Values[], size: number) => Record<string, unknown>[];

/** Below this number of rows a function of its own does not pay off, and with this many columns it is too long. */
const FEW_ROWS = 1000;
const MANY_COLUMNS = 200;

/**
 * Makes objects with one literal that has all names, which is three times as fast as setting them one by one. Undefined if the page
 * forbids code that is made at run time.
 */
function compileObjects(names: readonly string[]): ObjectMaker | undefined {
	const parts = names.map((_, i) => `const c${i} = columns[${i}];`);
	const members = names.map((name, i) => `[${JSON.stringify(name)}]: c${i}[row]`);
	const loop = `for (let row = 0; row < size; row++) objects[row] = { ${members.join(", ")} };`;
	try {
		return new Function("columns", "size", `${parts.join(" ")} const objects = new Array(size); ${loop} return objects;`) as ObjectMaker;
	} catch {
		return undefined;
	}
}

/** Gives a function that makes objects with these names. A name that is there twice has the last value. */
export function objectMaker(names: readonly string[]): ObjectMaker {
	let compiled: ObjectMaker | undefined;
	let isTried = names.length > MANY_COLUMNS;
	return (columns, size) => {
		if (size >= FEW_ROWS && !isTried) {
			isTried = true;
			compiled = compileObjects(names);
		}
		return compiled ? compiled(columns, size) : makeObjects(names, columns, size);
	};
}

function makeObjects(names: readonly string[], columns: readonly Values[], size: number): Record<string, unknown>[] {
	const isPlain = !names.includes("__proto__");
	const objects: Record<string, unknown>[] = new Array(size);
	for (let row = 0; row < size; row++) {
		const object: Record<string, unknown> = {};
		for (let i = 0; i < names.length; i++) {
			if (isPlain) object[names[i]!] = columns[i]![row];
			else setMember(object, names[i]!, columns[i]![row]);
		}
		objects[row] = object;
	}
	return objects;
}

export const makeArrays = (columns: readonly Values[], size: number): unknown[][] =>
	each(size, (row) => columns.map((values) => values[row])) as unknown[][];

/** Values of several types side by side. */
function variants(column: ColumnVariant, typeOf: (index: number) => DataType, options: Inner): Values {
	const parts = column.variants.map((part, i) => (part.size > 0 ? toValues(part, typeOf(i), options) : []));
	return each(column.size, (row) => (column.isNullAt(row) ? null : parts[column.discriminators[row]!]![column.offsets[row]!]));
}

const dynamicValues = (column: ColumnVariant, options: Inner): Values =>
	variants(column, (index) => parseType(column.types[index]!), { ...options, inJson: true });

/** Objects whose paths such as `a.b` are objects within objects. */
function documents(column: ColumnObject, type: JsonType, options: Inner): Values {
	const inner = { ...options, inJson: true };
	const paths: { readonly path: readonly string[]; readonly values: Values; readonly isTyped: boolean }[] = [];
	const add = (path: ByteString, values: Values, isTyped: boolean): void => {
		paths.push({ path: decodeUtf8(path).split("."), values, isTyped });
	};
	for (const [path, values] of column.typedPaths) add(path, toValues(values, type.typedPaths.get(path)!, inner), true);
	for (const [path, values] of column.dynamicPaths) add(path, dynamicValues(values, inner), false);
	const put = (root: Record<string, unknown>, path: readonly string[], value: unknown): void => {
		let object = root;
		for (const name of path.slice(0, -1)) {
			let next = Object.hasOwn(object, name) ? object[name] : undefined;
			if (next === null || typeof next !== "object" || Array.isArray(next)) {
				next = {};
				setMember(object, name, next);
			}
			object = next as Record<string, unknown>;
		}
		setMember(object, path.at(-1)!, value);
	};
	const { sharedData, sharedPaths } = column;
	return each(column.size, (row) => {
		const root: Record<string, unknown> = {};
		// A path without a type that is null is not there.
		for (const { path, values, isTyped } of paths) if (isTyped || values[row] !== null) put(root, path, values[row]);
		for (let i = sharedData.offsets[row]!; i < sharedData.offsets[row + 1]!; i++) {
			put(root, decodeUtf8(sharedPaths.get(i)).split("."), dynamicValues(column.sharedValueAt(i), inner)[0]);
		}
		return root;
	});
}

interface Inner extends ValueOptions {
	/** Within a value whose types come with the data, integers are numbers wherever a number is exact. */
	readonly inJson?: boolean;
}

/** The values of a column in the types of JavaScript. */
export function toValues(given: Column, type: DataType, options: Inner): Values {
	if (given.isConst) {
		const one = given.slice(0, 1).full();
		const valueOf = (): unknown => toValues(one, type, options)[0];
		const value = given.size > 0 ? valueOf() : null;
		// Rows must not share an object that somebody could change.
		return value !== null && typeof value === "object" ? each(given.size, valueOf) : new Array(given.size).fill(value);
	}
	const column = given;
	const { size } = column;
	switch (type.id) {
		case "uint8":
		case "uint16":
		case "uint32":
		case "int8":
		case "int16":
		case "int32":
		case "float32":
		case "float64":
			return Array.from((column as ColumnVector).data as Float64Array);
		case "uint64":
		case "int64":
		case "uint128":
		case "int128":
		case "uint256":
		case "int256":
		case "interval":
			return integers(column, options.int64 ?? (options.inJson ? "either" : "bigint"));
		case "bool":
			return each(size, (row) => column.get(row) !== 0);
		case "decimal32":
		case "decimal64":
		case "decimal128":
		case "decimal256": {
			const written = texts(column, type);
			return options.decimal === "number" ? written.map(Number) : written;
		}
		case "string":
		case "fixed_string":
			return options.string === "bytes"
				? each(size, (row) => stringToBytes(column.get(row) as ByteString))
				: each(size, (row) => decodeUtf8(column.get(row) as ByteString));
		case "date":
		case "date32":
			return each(size, (row) => new Date((column.get(row) as number) * DAY).toISOString().slice(0, 10));
		case "datetime":
			return options.datetime === "string" ? texts(column, type) : each(size, (row) => new Date((column.get(row) as number) * 1000));
		case "datetime64":
			return options.datetime === "string" ? texts(column, type) : dates(column, type as DateTime64Type);
		case "enum8":
		case "enum16":
			return each(size, (row) => decodeUtf8((type as EnumType).nameOf(column.get(row) as number)));
		case "array": {
			const { offsets, data } = column as ColumnArray;
			const start = offsets[0]!;
			const items = toValues(data.slice(start, offsets[size]!), (type as ArrayType).nested, options);
			return each(size, (row) => items.slice(offsets[row]! - start, offsets[row + 1]! - start));
		}
		case "tuple": {
			const { elements, names, hasNames } = type as TupleType;
			const columns = elements.map((element, i) => toValues((column as ColumnTuple).elements[i]!, element, options));
			return hasNames ? makeObjects(names.map(decodeUtf8), columns, size) : makeArrays(columns, size);
		}
		case "map": {
			const { offsets, data } = (column as ColumnMap).nested;
			const start = offsets[0]!;
			const { elements } = data.slice(start, offsets[size]!) as ColumnTuple;
			const keys = toValues(elements[0]!, (type as MapType).key, options);
			const values = toValues(elements[1]!, (type as MapType).value, options);
			return each(size, (row) => {
				const map = new Map<unknown, unknown>();
				for (let i = offsets[row]! - start; i < offsets[row + 1]! - start; i++) map.set(keys[i], values[i]);
				return map;
			});
		}
		case "nullable": {
			const { nested, nulls } = column as ColumnNullable;
			if ((type as NullableType).onlyNull) return new Array(size).fill(null);
			const values = toValues(nested, (type as NullableType).nested, options);
			for (let row = 0; row < size; row++) if (nulls[row]) values[row] = null;
			return values;
		}
		case "low_cardinality": {
			const { dictionary, indexes } = column as ColumnLowCardinality;
			const values = toValues(dictionary, (type as LowCardinalityType).nested, options);
			return Array.from(indexes, (index) => {
				const value = values[index];
				// Only immutable values may be shared between rows.
				if (value instanceof Date) return new Date(value.getTime());
				return value instanceof Uint8Array ? value.slice() : value;
			});
		}
		case "variant":
			return variants(column as ColumnVariant, (index) => (type as VariantType).variants[index]!, options);
		case "dynamic":
			return dynamicValues(column as ColumnVariant, options);
		case "json":
			return documents(column as ColumnObject, type as JsonType, options);
		case "nothing":
			return new Array(size).fill(null);
		case "aggregate_function": {
			const serialization = getSerialization(type);
			const output = new ByteWriter(64);
			return each(size, (row) => {
				output.clear();
				serialization.writeBinary(column, row, output, textSettings);
				return output.view().slice();
			});
		}
		default:
			return texts(column, type);
	}
}
