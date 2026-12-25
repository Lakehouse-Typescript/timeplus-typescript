import type { DataType, TypeId } from "./data-type.ts";
import { isDecimal, isLowCardinality, isNullable, isTuple } from "./index.ts";

const sizes: Partial<Record<TypeId, number>> = {
	nothing: 0,
	bool: 1,
	uint8: 1,
	int8: 1,
	enum8: 1,
	uint16: 2,
	int16: 2,
	enum16: 2,
	date: 2,
	uint32: 4,
	int32: 4,
	float32: 4,
	date32: 4,
	datetime: 4,
	ipv4: 4,
	uint64: 8,
	int64: 8,
	float64: 8,
	datetime64: 8,
	interval: 8,
	uint128: 16,
	int128: 16,
	uuid: 16,
	ipv6: 16,
	uint256: 32,
	int256: 32,
};

/** The most bytes that a value takes in the memory of Proton; undefined if there is no such number, as for strings. */
export function maximumSize(type: DataType): number | undefined {
	if (isLowCardinality(type)) return maximumSize(type.nested);
	if (isNullable(type)) {
		const inner = maximumSize(type.nested);
		return inner === undefined ? undefined : inner + 1;
	}
	if (isTuple(type)) {
		let sum = 0;
		for (const element of type.elements) {
			const size = maximumSize(element);
			if (size === undefined) return undefined;
			sum += size;
		}
		return sum;
	}
	if (isDecimal(type)) return type.precision <= 9 ? 4 : type.precision <= 18 ? 8 : type.precision <= 38 ? 16 : 32;
	if (type.id === "fixed_string") return (type as DataType & { width: number }).width;
	return sizes[type.id];
}
