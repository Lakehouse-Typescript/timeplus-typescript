import { type Value, vectorWidth, type VectorKind } from "../../columns/index.ts";
import {
	type DataType,
	isDateTime,
	isDateTime64,
	isDecimal,
	isEnum,
	isFloat,
	isInteger,
	isStringOrFixedString,
	removeLowCardinality,
} from "../../types/index.ts";
import type { FunctionDefinition } from "../function.ts";
import { integerLimits, wrapBigint } from "./numbers.ts";

/** Between which values conversions keep the order. A null stands for a range without an end. */

type Monotonicity = ReturnType<NonNullable<FunctionDefinition["monotonicity"]>>;
const always: Monotonicity = { increasing: true, always: true };
const here: Monotonicity = { increasing: true };

const isDay = (type: DataType) => type.id === "date" || type.id === "date32";
/** True for types whose values are kept as one number. */
const isKeptAsNumber = (type: DataType) =>
	isInteger(type) ||
	isFloat(type) ||
	isDecimal(type) ||
	type.id === "bool" ||
	isDay(type) ||
	isDateTime(type) ||
	isDateTime64(type) ||
	isEnum(type);

const isWhole = (value: Value): value is number | bigint | null =>
	value === null || typeof value === "bigint" || (typeof value === "number" && Number.isInteger(value));

const isWholeOrFloat = (value: Value): value is number | bigint | null =>
	value === null || typeof value === "number" || typeof value === "bigint";

function toNumber(from: DataType, to: DataType & { kind: VectorKind }, left: Value, right: Value): Monotonicity {
	const type = removeLowCardinality(from);
	if (!isKeptAsNumber(type) || !("kind" in type)) return undefined;
	const kind = type.kind as VectorKind;
	if (kind === to.kind || isFloat(to)) return always;
	const [least, most] = integerLimits(to.kind);
	if (isFloat(type)) {
		if (typeof left !== "number" || typeof right !== "number") return undefined;
		const fits = (value: number) => value >= Number(least) && value <= Number(most);
		return fits(left) && fits(right) ? here : undefined;
	}
	if (!isWhole(left) || !isWhole(right)) return undefined;
	const [width, newWidth] = [vectorWidth[kind], vectorWidth[to.kind] ?? 16];
	if (width === undefined) return undefined;
	const wasUnsigned = kind.startsWith("u");
	const isUnsigned = to.kind.startsWith("u");
	const sameHalf = (left === null ? wasUnsigned : left >= 0) === (right === null ? !wasUnsigned : right >= 0);
	if (width <= newWidth) {
		if (wasUnsigned === isUnsigned || (width < newWidth && !isUnsigned)) return always;
		return sameHalf ? here : undefined;
	}
	if (left === null || right === null) return undefined;
	const [a, b] = [BigInt.asUintN(64, BigInt(left)), BigInt.asUintN(64, BigInt(right))];
	const bits = BigInt(newWidth * 8);
	if (a >> bits !== b >> bits) return undefined;
	return isUnsigned || wrapBigint(a, to.kind) >= 0n === wrapBigint(b, to.kind) >= 0n ? here : undefined;
}

function toDate(type: DataType, left: Value, right: Value): Monotonicity {
	if (isDay(type) || isDateTime(type) || isDateTime64(type) || /^(bool|u?int(8|16))$/.test(type.id)) return always;
	if (!isWholeOrFloat(left) || !isWholeOrFloat(right)) return undefined;
	// Small numbers are days, and larger ones are seconds.
	if ((left === null || left < 65535) && (right === null || right >= 65535)) return undefined;
	return isFloat(type) || (isInteger(type) && !/128|256/.test(type.id)) ? always : undefined;
}

function toText(from: DataType, left: Value, right: Value): Monotonicity {
	const type = removeLowCardinality(from);
	if (isDay(type) || isDateTime(type) || type.id === "string") return here;
	if (isEnum(type) || left === null || right === null || !isWhole(left) || !isWhole(right) || isFloat(type)) return undefined;
	if (left < 0 || right < 0) return undefined;
	const digits = (value: number | bigint) => String(value).length;
	return digits(left) === digits(right) && left > 0 === right > 0 ? here : undefined;
}

/** How the conversion of values between `left` and `right` changes their order; undefined if nothing is known. */
export function conversionMonotonicity(from: DataType, to: DataType, left: Value, right: Value): Monotonicity {
	if (isInteger(to) || isFloat(to) || to.id === "bool" || (isEnum(to) && isEnum(from))) {
		return toNumber(from, to as DataType & { kind: VectorKind }, left, right);
	}
	if (isDay(to)) return toDate(from, left, right);
	if (isDateTime(to)) return isKeptAsNumber(from) ? always : undefined;
	return to.id === "string" && !(isStringOrFixedString(from) && from.id !== "string") ? toText(from, left, right) : undefined;
}
