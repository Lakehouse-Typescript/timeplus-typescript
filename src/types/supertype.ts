import { DbError } from "../common/errors.ts";
import {
	ArrayType,
	type DataType,
	DateTime64Type,
	DateTimeType,
	type DecimalId,
	DecimalType,
	DynamicType,
	IntervalType,
	intervalUnits,
	LowCardinalityType,
	MapType,
	maxDecimalPrecision,
	NullableType,
	removeNullable,
	TupleType,
	type TypeId,
	types,
	VariantType,
} from "./data-type.ts";

type OnError = "throw" | "null" | "string";

const integerBits: Partial<Record<TypeId, readonly [signed: boolean, bits: number]>> = {
	bool: [false, 8],
	uint8: [false, 8],
	uint16: [false, 16],
	uint32: [false, 32],
	uint64: [false, 64],
	uint128: [false, 128],
	uint256: [false, 256],
	int8: [true, 8],
	enum8: [true, 8],
	int16: [true, 16],
	enum16: [true, 16],
	int32: [true, 32],
	int64: [true, 64],
	int128: [true, 128],
	int256: [true, 256],
};

/** Names of the kinds of types in messages about numbers, in the order of the numbers that Proton has for them. */
const kinds =
	"Nothing UInt8 UInt16 UInt32 UInt64 UInt128 UInt256 Int8 Int16 Int32 Int64 Int128 Int256 Float32 Float64 Date Date32 DateTime DateTime64 " +
	"String FixedString Enum8 Enum16 Decimal32 Decimal64 Decimal128 Decimal256 UUID Array Tuple Set Interval Nullable Function " +
	"AggregateFunction LowCardinality Map Object Bool IPv4 IPv6 JSONPaths Variant Dynamic";
const kindNames = kinds.split(" ");

/** The names of kinds in the order that a hash set of libc++ has them after they were put in one by one. */
function setOrder(ids: readonly TypeId[]): string[] {
	const numbers = ids.map((id) => {
		const name = id === "json" ? "object" : id === "bool" ? "uint8" : id.replaceAll("_", "");
		return kindNames.findIndex((kind) => kind.toLowerCase() === name);
	});
	let buckets = 2;
	let order: number[] = [];
	for (const number of new Set(numbers)) {
		if (order.length + 1 > buckets) buckets = { 2: 5, 5: 11, 11: 23 }[buckets] ?? 47;
		const first = order.findIndex((other) => other % buckets === number % buckets);
		order = first <= 0 ? [number, ...order] : [...order.slice(0, first), number, ...order.slice(first)];
	}
	return order.map((number) => kindNames[number] ?? "");
}

/** Decimal digits that hold every value of an integer type. */
const integerDigits: Partial<Record<TypeId, number>> = {
	bool: 3,
	int8: 3,
	uint8: 3,
	int16: 5,
	uint16: 5,
	int32: 10,
	uint32: 10,
	int64: 19,
	uint64: 20,
};

/** The smallest type that holds the values of all the given types without loss, or `undefined`. */
export function tryLeastSupertype(list: readonly DataType[]): DataType | undefined {
	return leastSupertype(list, "null");
}

/** The smallest type that holds the values of all the given types without loss. Throws if there is none. */
export function getLeastSupertype(list: readonly DataType[]): DataType {
	return leastSupertype(list, "throw")!;
}

export function getLeastSupertypeOrString(list: readonly DataType[]): DataType {
	return leastSupertype(list, "string")!;
}

/** The common type, or a variant of all types if there is none. */
export function getLeastSupertypeOrVariant(list: readonly DataType[]): DataType {
	const common = leastSupertype(list, "null");
	if (common) return common;
	return new VariantType(list.flatMap((type) => (type instanceof VariantType ? type.variants : [removeNullable(type)])));
}

function leastSupertype(list: readonly DataType[], onError: OnError): DataType | undefined {
	const none = (reason?: string, names = list.map((type) => type.name).join(", ")): DataType | undefined => {
		if (onError === "string") return types.string;
		if (onError === "null") return undefined;
		throw new DbError(
			"NO_COMMON_TYPE",
			`There is no supertype for types ${names} are incompatible, and a function or an expression cannot return those incompatible data types.${reason ? ` ${reason}` : ""}`,
		);
	};
	const first = list[0];
	if (!first) return types.nothing;
	if (list.every((type) => type.equals(first))) return first;

	const dynamics = list.filter((type) => type instanceof DynamicType);
	if (dynamics.length > 0) return new DynamicType(Math.max(...dynamics.map((type) => type.maxTypes)));

	const something = list.filter((type) => type.id !== "nothing");
	if (something.length < list.length) return leastSupertype(something, onError);

	const arrays = list.filter((type) => type instanceof ArrayType);
	if (arrays.length > 0) {
		if (arrays.length < list.length) return none("because some of them are array and some of them are not");
		const nested = leastSupertype(
			arrays.map((type) => type.nested),
			onError,
		);
		return nested && new ArrayType(nested);
	}

	const tuples = list.filter((type) => type instanceof TupleType);
	if (tuples.length > 0) {
		const width = tuples[0]!.elements.length;
		if (tuples.some((type) => type.elements.length !== width)) return none("because tuples have different sizes");
		if (tuples.length < list.length) return none("because some of them are tuple and some of them are not");
		const elements: DataType[] = [];
		for (let i = 0; i < width; i++) {
			const element = leastSupertype(
				tuples.map((type) => type.elements[i]!),
				onError,
			);
			if (!element) return undefined;
			elements.push(element);
		}
		return new TupleType(elements);
	}

	const maps = list.filter((type) => type instanceof MapType);
	if (maps.length > 0) {
		if (maps.length < list.length) return none("because some of them are maps and some of them are not");
		const key = leastSupertype(
			maps.map((type) => type.key),
			onError,
		);
		const value = leastSupertype(
			maps.map((type) => type.value),
			onError,
		);
		return key && value && new MapType(key, value);
	}

	const dictionaries = list.filter((type) => type instanceof LowCardinalityType);
	if (dictionaries.length > 0) {
		const nested = leastSupertype(
			list.map((type) => (type instanceof LowCardinalityType ? type.nested : type)),
			onError,
		);
		return nested && dictionaries.length === list.length ? new LowCardinalityType(nested) : nested;
	}

	const nullables = list.filter((type) => type instanceof NullableType);
	if (nullables.length > 0) {
		const nested = leastSupertype(
			list
				.filter((type) => !(type instanceof NullableType && type.onlyNull))
				.map((type) => (type instanceof NullableType ? type.nested : type)),
			onError,
		);
		return nested && (nested instanceof VariantType ? nested : new NullableType(nested));
	}

	const ids = new Set(list.map((type) => type.id));
	const only = (...allowed: TypeId[]): boolean => [...ids].every((id) => allowed.includes(id));

	if (ids.has("string") || ids.has("fixed_string")) {
		return only("string", "fixed_string") ? types.string : none("because some of them are String/FixedString and some of them are not");
	}

	if (ids.has("date") || ids.has("date32") || ids.has("datetime") || ids.has("datetime64")) {
		if (!only("date", "date32", "datetime", "datetime64")) {
			return none("because some of them are date/date32/datetime/datetime64 and some of them are not");
		}
		if (!ids.has("datetime64")) {
			if (!ids.has("date32")) return list.find((type) => type instanceof DateTimeType) ?? new DateTimeType();
			return ids.has("datetime") ? new DateTime64Type(0) : types.date32;
		}
		let best: DateTime64Type | undefined;
		for (const type of list) if (type instanceof DateTime64Type && (!best || type.scale >= best.scale)) best = type;
		return best;
	}

	if (ids.has("decimal32") || ids.has("decimal64") || ids.has("decimal128")) {
		if (!only("decimal32", "decimal64", "decimal128", ...(Object.keys(integerDigits) as TypeId[]))) {
			return none("because some of them have no lossless conversion to decimal");
		}
		const scale = Math.max(...list.map((type) => (type instanceof DecimalType ? type.scale : 0)));
		let integer: TypeId | undefined;
		for (const id of Object.keys(integerDigits) as TypeId[]) if (ids.has(id)) integer = id;
		let precision = scale + (integer ? integerDigits[integer]! : 0);
		if (scale === 0 && integer === "int32") precision = 9;
		if (scale === 0 && integer === "int64") precision = 18;
		if (precision > 38) return none(`because the least supertype is decimal(${precision},${scale})`);
		const id: DecimalId =
			ids.has("decimal128") || precision > 18 ? "decimal128" : ids.has("decimal64") || precision > 9 ? "decimal64" : "decimal32";
		return new DecimalType(maxDecimalPrecision[id], scale, id);
	}

	// A literal like 5 is a uint64 that can be an int64 as well.
	if (
		ids.has("uint64") &&
		(ids.has("int8") || ids.has("int16") || ids.has("int32") || ids.has("int64")) &&
		list.every((type) => type.id !== "uint64" || (type as { fitsSigned?: boolean }).fitsSigned)
	) {
		ids.delete("uint64");
		ids.add("int64");
	}
	let signed = 0;
	let unsigned = 0;
	let mantissa = 0;
	let others = false;
	for (const id of ids) {
		const integer = integerBits[id];
		if (integer) {
			if (integer[0]) signed = Math.max(signed, integer[1]);
			else unsigned = Math.max(unsigned, integer[1]);
		} else if (id === "float32") mantissa = Math.max(mantissa, 24);
		else if (id === "float64") mantissa = Math.max(mantissa, 53);
		else others = true;
	}
	const noneOfKinds = (reason: string) => none(reason, setOrder([...ids]).join(", "));
	if (signed || unsigned || mantissa) {
		if (others) return noneOfKinds("because some of them are numbers and some of them are not");
		let bits = Math.max(signed, unsigned);
		if (signed && unsigned >= signed) {
			if (bits === 64) {
				return noneOfKinds(
					"because some of them are signed integers and some are unsigned integers, but there is no signed integer type, that can exactly represent all required unsigned integer values",
				);
			}
			bits++;
		}
		if (mantissa) {
			const needed = Math.max(bits, mantissa);
			if (needed <= 24) return types.float32;
			if (needed <= 53) return types.float64;
			return noneOfKinds(
				" because some of them are integers and some are floating point, but there is no floating point type, that can exactly represent all required integers",
			);
		}
		// These two are the same type to Proton, so that the first one wins.
		if (only("bool", "uint8")) return list[0];
		for (const width of [8, 16, 32, 64, 128, 256] as const) if (bits <= width) return types[`${signed ? "int" : "uint"}${width}`];
		return noneOfKinds(
			" because some of them are signed integers and some are unsigned integers, but there is no signed integer type, that can exactly represent all required unsigned integer values",
		);
	}

	if (ids.has("interval")) {
		const units = list.filter((type) => type instanceof IntervalType).map((type) => intervalUnits.indexOf(type.unit));
		const smallest = Math.min(...units);
		const week = intervalUnits.indexOf("week");
		if (units.some((unit) => unit > week) && smallest <= week) {
			throw new DbError(
				"NO_COMMON_TYPE",
				`Cannot compare intervals ${list[0]!.name} and ${list[1]!.name} because the number of days in a month is not fixed`,
			);
		}
		if (units.length === list.length) return new IntervalType(intervalUnits[smallest]!);
	}
	return none();
}
