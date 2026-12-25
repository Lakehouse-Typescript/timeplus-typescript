import { JsonObjectValue, type Value, VariantValue } from "../../columns/index.ts";
import { ByteReader, ByteWriter } from "../../common/bytes.ts";
import { civilFromDays, daysFromCivil } from "../../common/days.ts";
import { DbError } from "../../common/errors.ts";
import { SipHash } from "../../common/hash/index.ts";
import { type DataType, isLowCardinality, isNullable, type JsonType, parseType, TupleType } from "../../types/index.ts";
import { fieldKind, fieldKinds } from "./fields.ts";
import { readCells, valueText, writeValue } from "./values.ts";

/** The values that the partition key has in all rows of a part. */
export type PartitionValues = readonly Value[];

const isWhole = (value: Value, type: DataType): boolean => value !== null && ["uint64", "int64"].includes(fieldKind(type));

function hashWords(hash: SipHash, value: bigint, bytes: number): void {
	const words = BigInt.asUintN(bytes * 8, value);
	for (let i = 0; i < bytes; i += 8) hash.updateU64((words >> BigInt(i * 8)) & 0xffffffffffffffffn);
}

const wideKinds: Record<string, number> = { uint128: 16, int128: 16, uint256: 32, int256: 32, decimal128: 16, decimal256: 32 };

/** Hashes a value together with a number for its kind, in the way that names of partitions have always been made. */
function hashValue(hash: SipHash, value: Value, type: DataType): void {
	if (isNullable(type) || isLowCardinality(type)) {
		hashValue(hash, value, type.nested);
		return;
	}
	if (value instanceof VariantValue) {
		hashValue(hash, value.value, parseType(value.type));
		return;
	}
	const kind = value === null ? "null" : fieldKind(type);
	hash.updateU8(kind === "uuid" ? fieldKinds.uint128 : fieldKinds[kind]);
	switch (kind) {
		case "null":
			return;
		case "uint64":
		case "int64":
		case "decimal64":
			hash.updateU64(BigInt.asUintN(64, BigInt(value as number | bigint)));
			return;
		case "float64":
			hash.updateF64(value as number);
			return;
		case "decimal32":
		case "ipv4":
			hash.updateU32(value as number);
			return;
		case "uuid":
			hashWords(hash, value as bigint, 16);
			return;
		case "ipv6":
			hash.updateText(value as string);
			return;
		case "string":
			hash.updateWords((value as string).length, 0);
			hash.updateText(value as string);
			return;
		case "array":
		case "tuple":
		case "map": {
			const elements = value as Value[];
			hash.updateWords(elements.length, 0);
			elements.forEach((element, i) => {
				hashValue(hash, element, elementType(type, i));
			});
			return;
		}
	}
	if (value instanceof JsonObjectValue) {
		const pathTypes = (type as JsonType).typedPaths;
		hash.updateWords(value.paths.size, 0);
		for (const [path, inner] of value.paths) {
			hash.updateText(path);
			hashValue(hash, inner, pathTypes.get(path) ?? type);
		}
		return;
	}
	const width = wideKinds[kind];
	if (!width) throw new DbError("NOT_IMPLEMENTED", `Type ${type.name} cannot be used in a partition key`);
	hashWords(hash, value as bigint, width);
}

function elementType(type: DataType, index: number): DataType {
	if (type.id === "tuple") return (type as TupleType).elements[index]!;
	if (type.id === "map") {
		const { key, value } = type as unknown as { key: DataType; value: DataType };
		return new TupleType([key, value]);
	}
	return (type as unknown as { nested: DataType }).nested;
}

const toDateNumber = (days: number): number => {
	const { year, month, day } = civilFromDays(days);
	return year * 10000 + month * 100 + day;
};

/** The first part of the names of parts: the values if they are whole numbers, or else a hash of them. */
export function partitionId(values: PartitionValues, types: readonly DataType[]): string {
	if (values.length === 0) return "all";
	if (values.every((value, i) => isWhole(value, types[i]!))) {
		return values.map((value, i) => (types[i]!.id === "date" ? toDateNumber(value as number) : String(value))).join("-");
	}
	const hash = new SipHash();
	values.forEach((value, i) => {
		hashValue(hash, value, types[i]!);
	});
	const words = new Int32Array(4);
	hash.finish128(words);
	return Array.from(new Uint8Array(words.buffer), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** The way back from {@link partitionId}; undefined if the types do not allow that. */
export function valuesOfPartitionId(id: string, types: readonly DataType[]): PartitionValues | undefined {
	if (types.length === 0) return [];
	if (types.some((type) => isNullable(type) || !["uint64", "int64"].includes(fieldKind(type)))) return undefined;
	const parts = id.match(types.length === 1 ? /^-?\d+$/ : /-?\d+(?=-|$)/g);
	if (!parts || parts.length !== types.length) {
		throw new DbError("CANNOT_PARSE_INPUT_ASSERTION_FAILED", `Cannot parse input: expected '-' before: '${id}'`);
	}
	return parts.map((part, i) => {
		const type = types[i]!;
		if (type.id === "date") {
			const number = Number(part);
			if (number < 10000000 || number > 99999999)
				throw new DbError("INVALID_PARTITION_VALUE", `Cannot parse partition_id: got unexpected Date: ${number}`);
			return daysFromCivil(Math.floor(number / 10000), Math.floor(number / 100) % 100, number % 100);
		}
		return typeof type.defaultValue() === "bigint" ? BigInt(part) : Number(part);
	});
}

/** The values as `system.parts` and messages show them. */
export function partitionText(values: PartitionValues, types: readonly DataType[]): string {
	if (types.length === 0) return "tuple()";
	return types.length === 1 ? valueText(types[0]!, values[0]!) : valueText(new TupleType(types), [...values]);
}

/** `partition.dat` */
export function writePartition(values: PartitionValues, types: readonly DataType[]): Uint8Array {
	const output = new ByteWriter();
	values.forEach((value, i) => {
		writeValue(output, types[i]!, value);
	});
	return output.copy();
}

export function readPartition(bytes: Uint8Array, types: readonly DataType[]): PartitionValues {
	const input = new ByteReader(bytes);
	return types.map((type) => readCells(input, type, 1).get(0));
}
