import type { AggregateFunctionType } from "../aggregates/aggregate-function.ts";
import { setSharedValueCodec } from "../columns/index.ts";
import {
	type ArrayType,
	type BoolType,
	type DataType,
	type DateTime64Type,
	type DateTimeType,
	type DateType,
	type DecimalType,
	type DynamicType,
	type EnumType,
	type FixedStringType,
	type FloatType,
	type IntegerType,
	type IntervalType,
	type Ipv4Type,
	type Ipv6Type,
	type JsonType,
	type LowCardinalityType,
	type MapType,
	type NullableType,
	removeNullable,
	type TupleType,
	type UuidType,
	type VariantType,
} from "../types/index.ts";
import { AggregateStateSerialization } from "./aggregate-state.ts";
import type { BaseSerialization } from "./base.ts";
import { CellWriter } from "./cell-writer.ts";
import { DynamicSerialization, sharedValueCodec } from "./dynamic.ts";
import { LowCardinalitySerialization } from "./low-cardinality.ts";
import { ArraySerialization, MapSerialization, TupleSerialization } from "./nested.ts";
import { NullableSerialization } from "./nullable.ts";
import { FloatSerialization, IntegerSerialization } from "./number.ts";
import { ObjectSerialization } from "./object.ts";
import {
	DateSerialization,
	DateTime64Serialization,
	DateTimeSerialization,
	Ipv4Serialization,
	Ipv6Serialization,
	UuidSerialization,
} from "./quoted.ts";
import type { Serialization } from "./serialization.ts";
import {
	BoolSerialization,
	DecimalSerialization,
	EnumSerialization,
	FixedStringSerialization,
	NoSerialization,
	NothingSerialization,
	StringSerialization,
} from "./simple.ts";
import { VariantSerialization } from "./variant.ts";

export type { CellSerialization, CellWriter } from "./cell-writer.ts";
export * from "./format-settings.ts";
export { readTextOrDefault, takeNull } from "./nullable.ts";
export type * from "./serialization.ts";

const known = new WeakMap<DataType, BaseSerialization>();

/** Like {@link getSerialization}, for the parts of this folder that need more than the interface. */
export function serializationOf(type: DataType): BaseSerialization {
	let serialization = known.get(type);
	if (!serialization) {
		serialization = make(type);
		known.set(type, serialization);
	}
	return serialization;
}

/** How values of a type are written and read. */
export function getSerialization(type: DataType): Serialization {
	return serializationOf(type);
}

/** For formats that write one value after the other. Each of them needs writers of its own, since these remember a column. */
export function newCellWriter(type: DataType): CellWriter {
	return new CellWriter(serializationOf(type), newCellWriter);
}

function make(type: DataType): BaseSerialization {
	switch (type.id) {
		case "uint8":
		case "uint16":
		case "uint32":
		case "uint64":
		case "uint128":
		case "uint256":
		case "int8":
		case "int16":
		case "int32":
		case "int64":
		case "int128":
		case "int256":
		case "interval":
			return new IntegerSerialization(type as IntegerType | IntervalType);
		case "float32":
		case "float64":
			return new FloatSerialization(type as FloatType);
		case "bool":
			return new BoolSerialization(type as BoolType);
		case "decimal32":
		case "decimal64":
		case "decimal128":
		case "decimal256":
			return new DecimalSerialization(type as DecimalType);
		case "string":
			return new StringSerialization(type);
		case "fixed_string":
			return new FixedStringSerialization(type as FixedStringType);
		case "enum8":
		case "enum16":
			return new EnumSerialization(type as EnumType);
		case "date":
		case "date32":
			return new DateSerialization(type as DateType);
		case "datetime":
			return new DateTimeSerialization(type as DateTimeType);
		case "datetime64":
			return new DateTime64Serialization(type as DateTime64Type);
		case "uuid":
			return new UuidSerialization(type as UuidType);
		case "ipv4":
			return new Ipv4Serialization(type as Ipv4Type);
		case "ipv6":
			return new Ipv6Serialization(type as Ipv6Type);
		case "nullable":
			return new NullableSerialization(type as NullableType, serializationOf((type as NullableType).nested));
		case "array":
			return new ArraySerialization(type as ArrayType, serializationOf((type as ArrayType).nested));
		case "tuple":
			return new TupleSerialization(type as TupleType, (type as TupleType).elements.map(serializationOf));
		case "map": {
			const { nested } = type as MapType;
			return new MapSerialization(type as MapType, new ArraySerialization(nested, serializationOf(nested.nested)));
		}
		case "low_cardinality": {
			const { nested } = type as LowCardinalityType;
			return new LowCardinalitySerialization(type as LowCardinalityType, serializationOf(nested), serializationOf(removeNullable(nested)));
		}
		case "aggregate_function":
			return new AggregateStateSerialization(type as AggregateFunctionType);
		case "nothing":
			return new NothingSerialization(type);
		case "variant":
			return new VariantSerialization(type as VariantType, (type as VariantType).variants.map(serializationOf));
		case "dynamic":
			return new DynamicSerialization(type as DynamicType, serializationOf);
		case "json":
			return new ObjectSerialization(type as JsonType, serializationOf);
		default:
			return new NoSerialization(type);
	}
}

setSharedValueCodec(sharedValueCodec(serializationOf));
