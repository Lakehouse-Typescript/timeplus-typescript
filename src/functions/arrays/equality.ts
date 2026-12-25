import { type Column, ColumnVector, ColumnWide, type VectorKind, vectorWidth } from "../../columns/index.ts";
import { DbError } from "../../common/errors.ts";
import {
	type ArrayType,
	type DataType,
	type DecimalType,
	isDateTime64,
	isDecimal,
	isFloat,
	isInteger,
	type LowCardinalityType,
	type MapType,
	type NullableType,
	type TupleType,
} from "../../types/index.ts";
import { convertNumbers } from "../core/convert-numbers.ts";
import { columnTypeName } from "../core/structure.ts";
import { fixedRows, textsOf } from "./support.ts";

/** The different ideas of equality that searches in arrays have. */

/** Compares a row of one column with a row of another. */
export type Match = (a: number, b: number) => boolean;

const smallIntegers = new Set(["bool", "date", "date32", "datetime", "enum8", "enum16", "interval"]);

/** Types whose columns are plain numbers of up to 64 bits, dates and enums included. */
export function isPlainNumber(type: DataType): boolean {
	return (isInteger(type) && type.bits <= 64) || isFloat(type) || smallIntegers.has(type.id);
}

export const isText = (type: DataType): boolean => type.id === "string" || type.id === "fixed_string";

/** Compares memory: numbers of one kind, fixed strings, ids and addresses. */
export function sameBytes(a: Column, b: Column): Match {
	const { data: left, width } = fixedRows(a)!;
	const { data: right } = fixedRows(b)!;
	if (width === 1) return (i, j) => left[i] === right[j];
	if (width === 2) return (i, j) => left[2 * i] === right[2 * j] && left[2 * i + 1] === right[2 * j + 1];
	return (i, j) => {
		for (let k = 0; k < width; k++) if (left[i * width + k] !== right[j * width + k]) return false;
		return true;
	};
}

/** Compares strings of any length; zeros at the end of a fixed string count. */
export function sameText(a: Column, b: Column): Match {
	const left = textsOf(a)!;
	const right = textsOf(b)!;
	return (i, j) => {
		const from = left.start(i);
		const start = right.start(j);
		const length = right.end(j) - start;
		if (left.end(i) - from !== length) return false;
		for (let k = 0; k < length; k++) if (left.chars[from + k] !== right.chars[start + k]) return false;
		return true;
	};
}

/** The type that C++ brings two numbers to before it compares them. */
function comparedAs(a: VectorKind, b: VectorKind): VectorKind {
	if (a === b) return a;
	if (a === "f64" || b === "f64") return "f64";
	if (a === "f32" || b === "f32") return "f32";
	const bytes = Math.max(vectorWidth[a], vectorWidth[b]);
	const isUnsigned = (kind: VectorKind): boolean => kind.startsWith("u") && vectorWidth[kind] === bytes;
	if (bytes < 4) return "i32";
	return `${isUnsigned(a) || isUnsigned(b) ? "u" : "i"}${bytes * 8}` as VectorKind;
}

/** Numbers as C++ compares them with `==`, where a negative number can equal a large one without sign. Both columns come in one kind. */
export function alignNumbers(a: Column, b: Column): readonly [ColumnVector, ColumnVector] {
	const kind = comparedAs(a.kind as VectorKind, b.kind as VectorKind);
	return [convertNumbers(a, kind, a.size) as ColumnVector, convertNumbers(b, kind, b.size) as ColumnVector];
}

export function sameNumbers(a: ColumnVector, b: ColumnVector): Match {
	if (a.kind === "i64" || a.kind === "u64") return sameBytes(a, b);
	const left = a.data;
	const right = b.data;
	return (i, j) => left[i] === right[j];
}

type FieldKind = "unsigned" | "signed" | "float" | "text" | "decimal" | (string & {});

/** The kinds of values that Proton tells apart inside of arrays: `1` as `uint8` is not `1` as `int8`. */
function fieldKind(type: DataType): FieldKind {
	if (type.id === "bool" || type.id === "date" || type.id === "datetime") return "unsigned";
	if (type.id === "date32" || type.id === "enum8" || type.id === "enum16" || type.id === "interval") return "signed";
	if (isInteger(type)) return `${type.signed ? "signed" : "unsigned"}${type.bits > 64 ? type.bits : ""}`;
	if (isFloat(type)) return "float";
	if (isText(type)) return "text";
	if (isDateTime64(type)) return "decimal64";
	return type.id;
}

/** Equality of the values that Proton makes of rows. Values of different kinds inside of arrays, tuples and maps are never equal. */
export function sameFields(a: Column, aType: DataType, b: Column, bType: DataType): Match {
	const left = fieldEquals(aType, bType);
	return (i, j) => left(a.get(i), b.get(j));
}

type Equals = (a: unknown, b: unknown) => boolean;

function plain(type: DataType): DataType {
	if (type.id === "nullable") return (type as NullableType).nested;
	return type.id === "low_cardinality" ? plain((type as LowCardinalityType).nested) : type;
}

function fieldEquals(aType: DataType, bType: DataType): Equals {
	const a = plain(aType);
	const b = plain(bType);
	const compare = valueEquals(a, b);
	return (x, y) => (x === null || y === null ? x === y : compare(x, y));
}

function allEqual(equals: readonly Equals[]): Equals {
	return (x, y) => {
		const left = x as unknown[];
		const right = y as unknown[];
		return left.length === right.length && left.every((value, i) => equals[i]!(value, right[i]));
	};
}

function valueEquals(a: DataType, b: DataType): Equals {
	if (fieldKind(a) !== fieldKind(b)) return () => false;
	if (a.id === "array") {
		const equals = fieldEquals((a as ArrayType).nested, (b as ArrayType).nested);
		return (x, y) => {
			const left = x as unknown[];
			const right = y as unknown[];
			return left.length === right.length && left.every((value, i) => equals(value, right[i]));
		};
	}
	if (a.id === "tuple") {
		const { elements } = b as TupleType;
		if ((a as TupleType).elements.length !== elements.length) return () => false;
		return allEqual((a as TupleType).elements.map((element, i) => fieldEquals(element, elements[i]!)));
	}
	if (a.id === "map") {
		const { key, value } = b as MapType;
		const entry = allEqual([fieldEquals((a as MapType).key, key), fieldEquals((a as MapType).value, value)]);
		return (x, y) => {
			const left = x as unknown[];
			const right = y as unknown[];
			return left.length === right.length && left.every((pair, i) => entry(pair, right[i]));
		};
	}
	if (isScaled(a) && isScaled(b)) {
		const factor = 10n ** BigInt(Math.abs(a.scale - b.scale));
		const [up, down] = a.scale < b.scale ? [factor, 1n] : [1n, factor];
		return (x, y) => BigInt(x as number | bigint) * up === BigInt(y as number | bigint) * down;
	}
	// biome-ignore lint/suspicious/noDoubleEquals: a bigint can equal a number
	return (x, y) => x == y;
}

const isScaled = (type: DataType): type is DecimalType => isDecimal(type) || isDateTime64(type);

/** Exact equality of single values, whatever types of numbers they have. */
export function sameValues(a: Column, aType: DataType, b: Column, bType: DataType): Match {
	const isNumber = (type: DataType): boolean => isPlainNumber(type) || isInteger(type);
	if (isNumber(aType) && isNumber(bType)) {
		if (a.kind === b.kind) return a instanceof ColumnVector ? sameNumbers(a, b as ColumnVector) : sameBytes(a, b);
		const isSmall = (column: Column): boolean => column instanceof ColumnVector && column.kind !== "i64" && column.kind !== "u64";
		if (isSmall(a) && isSmall(b)) {
			const left = (a as ColumnVector).data;
			const right = (b as ColumnVector).data;
			return (i, j) => left[i] === right[j];
		}
		// biome-ignore lint/suspicious/noDoubleEquals: a bigint can equal a number
		return (i, j) => a.get(i) == b.get(j);
	}
	if (isText(aType) && isText(bType)) return sameText(a, b);
	if (isScaled(aType) && isScaled(bType)) {
		const factor = 10n ** BigInt(Math.abs(aType.scale - bType.scale));
		const [up, down] = aType.scale < bType.scale ? [factor, 1n] : [1n, factor];
		return (i, j) => BigInt(a.get(i) as number | bigint) * up === BigInt(b.get(j) as number | bigint) * down;
	}
	if (isScaled(aType) && isNumber(bType)) {
		const factor = 10n ** BigInt(aType.scale);
		return (i, j) => BigInt(a.get(i) as number | bigint) === wholePart(b.get(j) as number | bigint) * factor;
	}
	if (isScaled(bType) && isNumber(aType)) {
		const equals = sameValues(b, bType, a, aType);
		return (i, j) => equals(j, i);
	}
	if (a instanceof ColumnWide && a.kind === b.kind) return sameBytes(a, b);
	return sameFields(a, aType, b, bType);
}

function wholePart(value: number | bigint): bigint {
	if (typeof value === "bigint") return value;
	return Number.isFinite(value) ? BigInt(Math.trunc(value)) : 0n;
}

/** The order of columns, by which nan equals nan. The columns have one type. */
export function sameOrder(a: Column, b: Column): Match {
	if (a.kind !== b.kind) throw new DbError("ILLEGAL_COLUMN", `Columns ${a.kind} and ${b.kind} cannot be compared`);
	return (i, j) => a.compare(i, b, j, 1) === 0;
}

export function cannotCompare(a: DataType, b: DataType): DbError {
	return new DbError("ILLEGAL_COLUMN", `Columns ${columnTypeName(a)} and ${columnTypeName(b)} cannot be compared`);
}
