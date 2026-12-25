import type { ColumnBuilder, Value } from "../../columns/index.ts";
import { type DataType, type FloatType, isArray, isDecimal, isMap, isNullable, isTuple } from "../../types/index.ts";

/** True for types whose single values Proton keeps as plain 64-bit integers. */
export function hasIntegerFields(type: DataType): boolean {
	if (isDecimal(type) || type.id === "datetime64" || type.id === "ipv4") return false;
	return /^[ui](8|16|32|64)$/.test((type as FloatType).kind ?? "");
}

const bits = new BigUint64Array(1);
const float = new Float64Array(bits.buffer);

function convert(value: Value, from: DataType, to: DataType): Value {
	if (value === null) return null;
	if (isNullable(from)) return convert(value, from.nested, to);
	if (isNullable(to)) return convert(value, from, to.nested);
	if (isArray(to) && isArray(from)) return (value as Value[]).map((item) => convert(item, from.nested, to.nested));
	if (isTuple(to) && isTuple(from)) return (value as Value[]).map((item, i) => convert(item, from.elements[i]!, to.elements[i]!));
	if (isMap(to) && isMap(from)) {
		return (value as Value[][]).map(([key, item]) => [convert(key!, from.key, to.key), convert(item!, from.value, to.value)]);
	}
	const { kind } = to as FloatType;
	if ((kind === "f64" || kind === "f32") && hasIntegerFields(from)) {
		bits[0] = BigInt.asUintN(64, BigInt(value as number | bigint));
		return kind === "f64" ? float[0]! : Math.fround(float[0]!);
	}
	const wanted = typeof to.defaultValue();
	if (wanted === "bigint" && typeof value === "number") return BigInt(value);
	return wanted === "number" && typeof value === "bigint" ? Number(value) : value;
}

/**
 * Appends a value of a type that is a part of the type of the column. Proton does not convert it, but takes its bits as they are: an integer
 * becomes a tiny float, and seconds become ticks.
 */
export function putField(output: ColumnBuilder, value: Value, from: DataType, to: DataType): void {
	output.append(convert(value, from, to));
}
