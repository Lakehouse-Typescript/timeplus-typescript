import {
	allocateVector,
	type Column,
	ColumnArray,
	type ColumnBuilder,
	ColumnConst,
	ColumnFixedString,
	ColumnLowCardinality,
	ColumnMap,
	ColumnNothing,
	ColumnNullable,
	ColumnString,
	ColumnTuple,
	ColumnVariant,
	ColumnVector,
	ColumnWide,
	emptyDynamic,
	isVectorKind,
	TupleBuilder,
	type Value,
	VectorBuilder,
	type VectorKind,
	vectorWidth,
	type WideKind,
} from "../columns/index.ts";
import { DbError } from "../common/errors.ts";
import { TimeZone } from "../common/time-zone.ts";

/** What a type is, without its parameters. */
export type TypeId =
	| "bool"
	| "uint8"
	| "uint16"
	| "uint32"
	| "uint64"
	| "uint128"
	| "uint256"
	| "int8"
	| "int16"
	| "int32"
	| "int64"
	| "int128"
	| "int256"
	| "float32"
	| "float64"
	| "decimal32"
	| "decimal64"
	| "decimal128"
	| "decimal256"
	| "date"
	| "date32"
	| "datetime"
	| "datetime64"
	| "string"
	| "fixed_string"
	| "uuid"
	| "ipv4"
	| "ipv6"
	| "enum8"
	| "enum16"
	| "interval"
	| "array"
	| "tuple"
	| "map"
	| "nullable"
	| "low_cardinality"
	| "variant"
	| "dynamic"
	| "json"
	| "aggregate_function"
	| "nothing"
	| "function"
	| "set";

/** A type of values. */
export abstract class DataType {
	abstract readonly id: TypeId;
	/** The name as SQL has it, for example `nullable(datetime64(3, 'UTC'))`. */
	abstract readonly name: string;

	/** An empty column. */
	abstract createColumn(): Column;
	abstract defaultValue(): Value;

	builder(capacity?: number): ColumnBuilder {
		return this.createColumn().builder(capacity);
	}

	/** A column with the given values. */
	columnOf(values: Iterable<Value>): Column {
		const builder = this.builder();
		for (const value of values) builder.append(value);
		return builder.finish();
	}

	/** A column that has one value in all of its rows. */
	constant(value: Value, size: number): ColumnConst {
		return new ColumnConst(this.columnOf([value]), size);
	}

	/** A column of default values, as `default_value_of_type_name` gives them. */
	defaults(size: number): Column {
		return this.fillers(size);
	}

	/** A column for cells that nobody has given. These are zeros, also for `date32`, but the first value of enums. */
	fillers(size: number): Column {
		return this.createColumn().gather(new Int32Array(size).fill(-1));
	}

	/** The name without that of a custom type such as `simple_aggregate_function`. */
	get baseName(): string {
		return this.name;
	}

	/** True if columns of both types hold the same thing. Neither custom names nor time zones count. */
	equals(other: DataType): boolean {
		return this === other || this.baseName === other.baseName;
	}

	/** True if the type can stand inside `nullable(…)`. */
	get canBeNullable(): boolean {
		return true;
	}

	/** True if the type can stand inside `low_cardinality(…)`. */
	get canBeLowCardinality(): boolean {
		return false;
	}

	/** True if values have an order for `ORDER BY`, `max` and so on. */
	get isComparable(): boolean {
		return true;
	}

	/** True if the type can be a key of sorting or grouping without being asked for. */
	get isNumber(): boolean {
		return false;
	}

	toString(): string {
		return this.name;
	}
}

type IntegerId =
	"uint8" | "uint16" | "uint32" | "uint64" | "uint128" | "uint256" | "int8" | "int16" | "int32" | "int64" | "int128" | "int256";

function emptyNumbers(kind: VectorKind | WideKind): Column {
	return isVectorKind(kind) ? new ColumnVector(kind, allocateVector(kind, 0)) : new ColumnWide(kind, new BigUint64Array(0));
}

const integerKinds: Record<IntegerId, VectorKind | WideKind> = {
	uint8: "u8",
	uint16: "u16",
	uint32: "u32",
	uint64: "u64",
	uint128: "u128",
	uint256: "u256",
	int8: "i8",
	int16: "i16",
	int32: "i32",
	int64: "i64",
	int128: "i128",
	int256: "i256",
};

/** Integers. */
export class IntegerType extends DataType {
	readonly id: IntegerId;
	readonly name: string;
	readonly kind: VectorKind | WideKind;
	readonly bits: number;
	readonly signed: boolean;
	/** For uint64 literals: the value would also fit int64. */
	readonly fitsSigned: boolean;

	constructor(id: IntegerId, fitsSigned = false) {
		super();
		this.id = id;
		this.name = id;
		this.kind = integerKinds[id];
		this.bits = vectorWidth[this.kind] * 8;
		this.signed = id.startsWith("int");
		this.fitsSigned = fitsSigned;
	}

	/** True if values are bigints. */
	get isBig(): boolean {
		return this.bits >= 64;
	}

	override get isNumber(): boolean {
		return true;
	}

	override get canBeLowCardinality(): boolean {
		return true;
	}

	override equals(other: DataType): boolean {
		return other.id === this.id || (other.id === "bool" && this.id === "uint8");
	}

	createColumn(): Column {
		return emptyNumbers(this.kind);
	}

	defaultValue(): Value {
		return this.isBig ? 0n : 0;
	}
}

export class FloatType extends DataType {
	readonly id: "float32" | "float64";
	readonly name: string;
	readonly kind: "f32" | "f64";

	constructor(id: "float32" | "float64") {
		super();
		this.id = id;
		this.name = id;
		this.kind = id === "float32" ? "f32" : "f64";
	}

	override get isNumber(): boolean {
		return true;
	}

	override get canBeLowCardinality(): boolean {
		return true;
	}

	createColumn(): Column {
		return emptyNumbers(this.kind);
	}

	defaultValue(): Value {
		return 0;
	}
}

/** Stored as 0 and 1 in one byte. */
export class BoolType extends DataType {
	readonly id = "bool";
	readonly name = "bool";
	readonly kind = "u8";

	override get isNumber(): boolean {
		return true;
	}

	override get canBeLowCardinality(): boolean {
		return true;
	}

	override equals(other: DataType): boolean {
		return other.id === "bool" || other.id === "uint8";
	}

	createColumn(): Column {
		return emptyNumbers("u8");
	}

	defaultValue(): Value {
		return 0;
	}
}

export type DecimalId = "decimal32" | "decimal64" | "decimal128" | "decimal256";
export const maxDecimalPrecision: Record<DecimalId, number> = { decimal32: 9, decimal64: 18, decimal128: 38, decimal256: 76 };
const decimalKinds: Record<DecimalId, VectorKind | WideKind> = {
	decimal32: "i32",
	decimal64: "i64",
	decimal128: "i128",
	decimal256: "i256",
};

/** Decimal numbers, stored as integers that are {@link scale} digits too large. */
export class DecimalType extends DataType {
	readonly id: DecimalId;
	readonly name: string;
	readonly precision: number;
	readonly scale: number;
	readonly kind: VectorKind | WideKind;

	constructor(precision: number, scale: number, id?: DecimalId) {
		super();
		if (precision < 1 || precision > 76) {
			throw new DbError("ARGUMENT_OUT_OF_BOUND", `Wrong precision: it must be between 1 and 76, got ${precision}`);
		}
		if (scale < 0 || scale > precision) {
			throw new DbError("ARGUMENT_OUT_OF_BOUND", "Negative scales and scales larger than precision are not supported");
		}
		this.id = id ?? (precision <= 9 ? "decimal32" : precision <= 18 ? "decimal64" : precision <= 38 ? "decimal128" : "decimal256");
		this.precision = precision;
		this.scale = scale;
		this.kind = decimalKinds[this.id];
		this.name = `decimal(${precision}, ${scale})`;
	}

	/** The widest type with this storage. */
	static widest(id: DecimalId, scale: number): DecimalType {
		return new DecimalType(maxDecimalPrecision[id], scale, id);
	}

	override equals(other: DataType): boolean {
		return other.id === this.id && (other as DecimalType).scale === this.scale;
	}

	createColumn(): Column {
		return emptyNumbers(this.kind);
	}

	defaultValue(): Value {
		return this.id === "decimal32" ? 0 : 0n;
	}
}

/** Days since 1970-01-01. */
export class DateType extends DataType {
	readonly id: "date" | "date32";
	readonly name: string;
	readonly kind: "u16" | "i32";

	constructor(id: "date" | "date32") {
		super();
		this.id = id;
		this.name = id;
		this.kind = id === "date" ? "u16" : "i32";
	}

	override get canBeLowCardinality(): boolean {
		return true;
	}

	createColumn(): Column {
		return emptyNumbers(this.kind);
	}

	defaultValue(): Value {
		return this.id === "date" ? 0 : -25567;
	}

	override defaults(size: number): Column {
		return this.id === "date" ? this.fillers(size) : new ColumnVector("i32", new Int32Array(size).fill(-25567));
	}
}

/** Name of the time zone of types and functions that have none of their own. */
let serverTimeZone = "UTC";

export function getServerTimeZone(): string {
	return serverTimeZone;
}

export function setServerTimeZone(name: string): void {
	serverTimeZone = name;
}

const nameEscapes: Readonly<Record<string, string>> = { "\b": "b", "\f": "f", "\n": "n", "\r": "r", "\t": "t", "\0": "0" };

/** Text as an SQL literal inside of the name of a type. */
export function quoteName(text: string): string {
	return `'${text.replace(/[\b\f\n\r\t\0\\']/g, (char) => `\\${nameEscapes[char] ?? char}`)}'`;
}

function checkTimeZone(name: string | undefined): void {
	if (name && !TimeZone.exists(name)) throw new DbError("BAD_ARGUMENTS", `Cannot load time zone ${name}`);
}

/** Seconds since 1970-01-01 00:00:00 UTC, in 32 bits. */
export class DateTimeType extends DataType {
	readonly id = "datetime";
	readonly name: string;
	readonly kind = "u32";
	/** Time zone for text and for calendar functions. */
	readonly timeZone: string;
	/** False if the time zone is that of the server because none was given. */
	readonly explicitTimeZone: boolean;

	constructor(timeZone?: string) {
		super();
		checkTimeZone(timeZone);
		this.timeZone = timeZone || serverTimeZone;
		this.explicitTimeZone = Boolean(timeZone);
		this.name = timeZone ? `datetime(${quoteName(timeZone)})` : "datetime";
	}

	override get canBeLowCardinality(): boolean {
		return true;
	}

	override equals(other: DataType): boolean {
		return other.id === "datetime";
	}

	createColumn(): Column {
		return emptyNumbers("u32");
	}

	defaultValue(): Value {
		return 0;
	}
}

/** Ticks of 10^-scale seconds since 1970-01-01 00:00:00 UTC. */
export class DateTime64Type extends DataType {
	readonly id = "datetime64";
	readonly name: string;
	readonly kind = "i64";
	readonly scale: number;
	readonly timeZone: string;
	readonly explicitTimeZone: boolean;

	constructor(scale: number, timeZone?: string) {
		super();
		if (scale > 18) throw new DbError("ARGUMENT_OUT_OF_BOUND", `Scale ${scale} is out of bounds`);
		checkTimeZone(timeZone);
		if (scale > 9)
			throw new DbError("ARGUMENT_OUT_OF_BOUND", `Scale ${scale} is too large for datetime64. Maximum is up to nanoseconds (9).`);
		this.scale = scale;
		this.timeZone = timeZone || serverTimeZone;
		this.explicitTimeZone = Boolean(timeZone);
		this.name = timeZone ? `datetime64(${scale}, ${quoteName(timeZone)})` : `datetime64(${scale})`;
	}

	override equals(other: DataType): boolean {
		return other.id === "datetime64" && (other as DateTime64Type).scale === this.scale;
	}

	createColumn(): Column {
		return emptyNumbers("i64");
	}

	defaultValue(): Value {
		return 0n;
	}
}

export class StringType extends DataType {
	readonly id = "string";
	readonly name = "string";

	override get canBeLowCardinality(): boolean {
		return true;
	}

	createColumn(): Column {
		return new ColumnString(new Uint32Array(1), new Uint8Array(0));
	}

	defaultValue(): Value {
		return "";
	}
}

export class FixedStringType extends DataType {
	readonly id = "fixed_string";
	readonly name: string;
	readonly width: number;

	constructor(width: number) {
		super();
		if (width === 0) throw new DbError("ARGUMENT_OUT_OF_BOUND", "the fixed_string size must be positive");
		if (width > 0xffffff) throw new DbError("ARGUMENT_OUT_OF_BOUND", "the fixed_string size is too large");
		this.width = width;
		this.name = `fixed_string(${width})`;
	}

	override get canBeLowCardinality(): boolean {
		return true;
	}

	createColumn(): Column {
		return new ColumnFixedString(this.width, new Uint8Array(0));
	}

	defaultValue(): Value {
		return "\0".repeat(this.width);
	}
}

export class UuidType extends DataType {
	readonly id = "uuid";
	readonly name = "uuid";

	override get canBeLowCardinality(): boolean {
		return true;
	}

	createColumn(): Column {
		return emptyNumbers("u128");
	}

	defaultValue(): Value {
		return 0n;
	}
}

export class Ipv4Type extends DataType {
	readonly id = "ipv4";
	readonly name = "ipv4";
	readonly kind = "u32";

	override get canBeLowCardinality(): boolean {
		return true;
	}

	createColumn(): Column {
		return emptyNumbers("u32");
	}

	defaultValue(): Value {
		return 0;
	}
}

export class Ipv6Type extends DataType {
	readonly id = "ipv6";
	readonly name = "ipv6";

	override get canBeLowCardinality(): boolean {
		return true;
	}

	createColumn(): Column {
		return new ColumnFixedString(16, new Uint8Array(0));
	}

	defaultValue(): Value {
		return "\0".repeat(16);
	}
}

/** Proton leaves a 0 where a value is missing, which it cannot read again if no name of the enum has it. */
class EnumBuilder extends VectorBuilder {
	readonly #first: number;

	constructor(kind: "i8" | "i16", first: number, capacity?: number) {
		super(kind, capacity);
		this.#first = first;
	}

	override appendDefault(): void {
		this.append(this.#first);
	}
}

export class EnumType extends DataType {
	readonly id: "enum8" | "enum16";
	readonly name: string;
	readonly kind: "i8" | "i16";
	/** Name and number of each value, by number. */
	readonly values: readonly (readonly [name: string, value: number])[];
	private readonly byName: Map<string, number>;
	private readonly byValue: Map<number, string>;

	constructor(id: "enum8" | "enum16", values: Iterable<readonly [string, number]>) {
		super();
		this.id = id;
		this.kind = id === "enum8" ? "i8" : "i16";
		this.values = [...values].sort((a, b) => a[1] - b[1]);
		if (this.values.length === 0) throw new DbError("EMPTY_DATA_PASSED", "DataTypeEnum enumeration cannot be empty");
		this.byName = new Map();
		this.byValue = new Map();
		for (const [name, value] of this.values) {
			const start = `in enum: '${name}' = ${value} and`;
			if (this.byName.has(name)) throw new DbError("SYNTAX_ERROR", `Duplicate names ${start} ${this.byName.get(name)}`);
			if (this.byValue.has(value)) throw new DbError("SYNTAX_ERROR", `Duplicate values ${start} '${value}'`);
			this.byName.set(name, value);
			this.byValue.set(value, name);
		}
		this.name = `${id}(${this.values.map(([name, value]) => `${quoteName(name)} = ${value}`).join(", ")})`;
	}

	/** The number of a name, if it is one of the enum. */
	find(name: string): number | undefined {
		return this.byName.get(name);
	}

	/** The name of a number, if it is one of the enum. */
	findName(value: number): string | undefined {
		return this.byValue.get(value);
	}

	nameOf(value: number): string {
		const name = this.byValue.get(value);
		if (name === undefined) throw new DbError("UNKNOWN_ELEMENT_OF_ENUM", `Unexpected value ${value} in enum`);
		return name;
	}

	createColumn(): Column {
		return emptyNumbers(this.kind);
	}

	defaultValue(): Value {
		return this.values[0]![1];
	}

	override builder(capacity?: number): ColumnBuilder {
		return new EnumBuilder(this.kind, this.values[0]![1], capacity);
	}

	override fillers(size: number): Column {
		const data = allocateVector(this.kind, size) as Int8Array;
		return new ColumnVector(this.kind, data.fill(this.values[0]![1]));
	}
}

export type IntervalUnit =
	"nanosecond" | "microsecond" | "millisecond" | "second" | "minute" | "hour" | "day" | "week" | "month" | "quarter" | "year";
export const intervalUnits: readonly IntervalUnit[] = [
	"nanosecond",
	"microsecond",
	"millisecond",
	"second",
	"minute",
	"hour",
	"day",
	"week",
	"month",
	"quarter",
	"year",
];

export class IntervalType extends DataType {
	readonly id = "interval";
	readonly name: string;
	readonly kind = "i64";
	readonly unit: IntervalUnit;

	constructor(unit: IntervalUnit) {
		super();
		this.unit = unit;
		this.name = `interval_${unit}`;
	}

	override get canBeLowCardinality(): boolean {
		return true;
	}

	createColumn(): Column {
		return emptyNumbers("i64");
	}

	defaultValue(): Value {
		return 0n;
	}
}

export class ArrayType extends DataType {
	readonly id = "array";
	readonly name: string;
	readonly nested: DataType;

	constructor(nested: DataType) {
		super();
		this.nested = nested;
		this.name = `array(${nested.name})`;
	}

	override equals(other: DataType): boolean {
		return other instanceof ArrayType && this.nested.equals(other.nested);
	}

	override get canBeNullable(): boolean {
		return false;
	}

	override get isComparable(): boolean {
		return this.nested.isComparable;
	}

	createColumn(): Column {
		return new ColumnArray(new Uint32Array(1), this.nested.createColumn());
	}

	defaultValue(): Value {
		return [];
	}
}

/** Quotes a name with backquotes if it needs them. */
export function quoteIfNeeded(name: string): string {
	if (/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(name) && !/^(distinct|all|table|null)$/i.test(name)) return name;
	return `\`${name.replace(/[\\`]/g, "\\$&").replace(/\n/g, "\\n").replace(/\t/g, "\\t")}\``;
}

export class TupleType extends DataType {
	readonly id = "tuple";
	readonly name: string;
	readonly elements: readonly DataType[];
	/** Names of the elements, `"1"`, `"2"` and so on if they have none. */
	readonly names: readonly string[];
	readonly hasNames: boolean;

	constructor(elements: readonly DataType[], names?: readonly string[]) {
		super();
		this.elements = elements;
		this.hasNames = names !== undefined && elements.length > 0;
		this.names = names ?? elements.map((_, index) => String(index + 1));
		if (names) {
			const seen = new Set<string>();
			for (const name of names) {
				if (name === "") throw new DbError("BAD_ARGUMENTS", "Names of tuple elements cannot be empty");
				if (seen.has(name)) {
					throw new DbError("DUPLICATE_COLUMN", `Names of tuple elements must be unique. Duplicate name: ${name}`);
				}
				seen.add(name);
			}
		}
		this.name = `tuple(${elements.map((element, i) => (this.hasNames ? `${quoteIfNeeded(names![i]!)} ${element.name}` : element.name)).join(", ")})`;
	}

	/** The names of `other` matter only if this type has names. */
	override equals(other: DataType): boolean {
		return (
			other instanceof TupleType &&
			this.elements.length === other.elements.length &&
			this.elements.every((element, i) => (!this.hasNames || this.names[i] === other.names[i]) && element.equals(other.elements[i]!))
		);
	}

	override get canBeNullable(): boolean {
		return false;
	}

	override get isComparable(): boolean {
		return this.elements.every((element) => element.isComparable);
	}

	createColumn(): Column {
		return new ColumnTuple(
			this.elements.map((element) => element.createColumn()),
			0,
		);
	}

	defaultValue(): Value {
		return this.elements.map((element) => element.defaultValue());
	}

	override builder(capacity?: number): ColumnBuilder {
		return new TupleBuilder(this.elements.map((element) => element.builder(capacity)));
	}

	override defaults(size: number): Column {
		return new ColumnTuple(
			this.elements.map((element) => element.defaults(size)),
			size,
		);
	}

	override fillers(size: number): Column {
		return new ColumnTuple(
			this.elements.map((element) => element.fillers(size)),
			size,
		);
	}
}

const keyTypes = new Set<TypeId>(["bool", "date", "date32", "datetime", "ipv4", "uuid", "enum8", "enum16", "interval", "nothing"]);

/** True for types that can be the key of a map: strings and what is an integer inside. */
export function canBeMapKey(type: DataType): boolean {
	const isString = (inner: DataType): boolean => inner.id === "string" || inner.id === "fixed_string";
	if (type.id === "low_cardinality") return isString((type as LowCardinalityType).nested);
	return isString(type) || type instanceof IntegerType || keyTypes.has(type.id);
}

export class MapType extends DataType {
	readonly id = "map";
	readonly name: string;
	readonly key: DataType;
	readonly value: DataType;

	/** The type that maps are stored as. */
	readonly nested: ArrayType;

	constructor(key: DataType, value: DataType) {
		super();
		if (!canBeMapKey(key)) throw new DbError("BAD_ARGUMENTS", `Type map cannot have a key of type ${key.name}`);
		this.key = key;
		this.value = value;
		this.nested = new ArrayType(new TupleType([key, value], ["keys", "values"]));
		this.name = `map(${key.name}, ${value.name})`;
	}

	override equals(other: DataType): boolean {
		return other instanceof MapType && this.key.equals(other.key) && this.value.equals(other.value);
	}

	override get canBeNullable(): boolean {
		return false;
	}

	override get isComparable(): boolean {
		return this.key.isComparable && this.value.isComparable;
	}

	createColumn(): Column {
		return ColumnMap.from(new Uint32Array(1), this.key.createColumn(), this.value.createColumn());
	}

	defaultValue(): Value {
		return [];
	}
}

export class NullableType extends DataType {
	readonly id = "nullable";
	readonly name: string;
	readonly nested: DataType;

	constructor(nested: DataType) {
		super();
		if (!nested.canBeNullable) {
			throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", `Nested type ${nested.name} cannot be inside Nullable type`);
		}
		this.nested = nested;
		this.name = `nullable(${nested.name})`;
	}

	/** True for the type of a bare `NULL`. */
	get onlyNull(): boolean {
		return this.nested.id === "nothing";
	}

	override equals(other: DataType): boolean {
		return other instanceof NullableType && this.nested.equals(other.nested);
	}

	override get canBeNullable(): boolean {
		return false;
	}

	override get canBeLowCardinality(): boolean {
		return this.nested.canBeLowCardinality;
	}

	override get isComparable(): boolean {
		return this.nested.isComparable;
	}

	createColumn(): Column {
		return new ColumnNullable(this.nested.createColumn(), new Uint8Array(0));
	}

	defaultValue(): Value {
		return null;
	}

	override defaults(size: number): Column {
		return new ColumnNullable(this.nested.defaults(size), new Uint8Array(size).fill(1));
	}
}

export class LowCardinalityType extends DataType {
	readonly id = "low_cardinality";
	readonly name: string;
	/** Type of the values, nullable or not. */
	readonly nested: DataType;

	constructor(nested: DataType) {
		super();
		if (!nested.canBeLowCardinality) {
			throw new DbError(
				"ILLEGAL_TYPE_OF_ARGUMENT",
				`Data type low_cardinality is supported only for numbers, strings, Date or DateTime, but got ${nested.name}`,
			);
		}
		this.nested = nested;
		this.name = `low_cardinality(${nested.name})`;
	}

	override equals(other: DataType): boolean {
		return other instanceof LowCardinalityType && this.nested.equals(other.nested);
	}

	override get canBeNullable(): boolean {
		return false;
	}

	createColumn(): Column {
		return new ColumnLowCardinality(this.nested.createColumn(), new Uint32Array(0));
	}

	defaultValue(): Value {
		return this.nested.defaultValue();
	}

	override defaults(size: number): Column {
		return new ColumnLowCardinality(this.nested.defaults(1), new Uint32Array(size));
	}
}

export class VariantType extends DataType {
	readonly id = "variant";
	readonly name: string;
	/** Sorted by name, each type once. */
	readonly variants: readonly DataType[];

	constructor(variants: Iterable<DataType>) {
		super();
		const byName = new Map<string, DataType>();
		for (const variant of variants) {
			if (variant.id === "nullable" || (variant.id === "low_cardinality" && (variant as LowCardinalityType).nested.id === "nullable")) {
				throw new DbError("BAD_ARGUMENTS", "nullable/low_cardinality(nullable) types are not allowed inside variant type");
			}
			if (variant.id === "variant") throw new DbError("BAD_ARGUMENTS", "Nested Variant types are not allowed");
			if (variant.id === "dynamic") throw new DbError("BAD_ARGUMENTS", "Dynamic type is not allowed inside Variant type");
			if (variant.id !== "nothing") byName.set(variant.name, variant);
		}
		this.variants = [...byName.values()].sort((a, b) => (a.name < b.name ? -1 : 1));
		if (this.variants.length === 0) throw new DbError("BAD_ARGUMENTS", "Type variant should have at least one nested type");
		if (this.variants.length > 255) throw new DbError("BAD_ARGUMENTS", "Type variant with more than 255 nested types is not allowed");
		this.name = `variant(${this.variants.map((variant) => variant.name).join(", ")})`;
	}

	/** Within a variant custom names count, since `bool` and `uint8` can both be there. */
	override equals(other: DataType): boolean {
		if (!(other instanceof VariantType) || this.variants.length !== other.variants.length) return false;
		const isCustom = (type: DataType): boolean => type.id === "bool" || type.name !== type.baseName;
		return this.variants.every((variant, i) => {
			const wanted = other.variants[i]!;
			return variant.equals(wanted) && (variant.name === wanted.name || !(isCustom(variant) || isCustom(wanted)));
		});
	}

	override get canBeNullable(): boolean {
		return false;
	}

	createColumn(): Column {
		return new ColumnVariant(
			this.variants.map((variant) => variant.name),
			this.variants.map((variant) => variant.createColumn()),
			new Uint8Array(0),
			new Uint32Array(0),
		);
	}

	defaultValue(): Value {
		return null;
	}
}

export class DynamicType extends DataType {
	readonly id = "dynamic";
	readonly name: string;
	readonly maxTypes: number;

	constructor(maxTypes = 32) {
		super();
		this.maxTypes = maxTypes;
		this.name = maxTypes === 32 ? "dynamic" : `dynamic(max_types=${maxTypes})`;
	}

	override get canBeNullable(): boolean {
		return false;
	}

	createColumn(): Column {
		return emptyDynamic(this.maxTypes);
	}

	defaultValue(): Value {
		return null;
	}
}

/** The type of `[]` elements and of a bare `NULL`: it has no values. */
export class NothingType extends DataType {
	readonly id = "nothing";
	readonly name = "nothing";

	override get canBeLowCardinality(): boolean {
		return false;
	}

	override get isComparable(): boolean {
		return false;
	}

	createColumn(): Column {
		return new ColumnNothing(0);
	}

	defaultValue(): Value {
		return null;
	}
}

/** The type of a lambda. */
export class FunctionType extends DataType {
	readonly id = "function";
	readonly name: string;
	readonly argumentTypes: readonly (DataType | undefined)[];
	readonly returnType: DataType | undefined;

	constructor(argumentTypes: readonly (DataType | undefined)[], returnType?: DataType) {
		super();
		this.argumentTypes = argumentTypes;
		this.returnType = returnType;
		const list = argumentTypes.map((type) => type?.name ?? "?").join(", ");
		this.name = `Function(${argumentTypes.length > 1 ? `(${list})` : list} -> ${returnType?.name ?? "?"})`;
	}

	override get canBeNullable(): boolean {
		return false;
	}

	override get isComparable(): boolean {
		return false;
	}

	createColumn(): Column {
		throw new DbError("NOT_IMPLEMENTED", `Method createColumn() is not implemented for data type ${this.name}`);
	}

	defaultValue(): Value {
		return null;
	}
}

/** The type of the right side of `IN`. */
export class SetType extends DataType {
	readonly id = "set";
	readonly name = "set";

	override get canBeNullable(): boolean {
		return false;
	}

	override get isComparable(): boolean {
		return false;
	}

	createColumn(): Column {
		throw new DbError("NOT_IMPLEMENTED", "Method createColumn() is not implemented for data type Set");
	}

	defaultValue(): Value {
		return null;
	}
}

/**
 * A type with a name of its own over another one, such as `point` or `simple_aggregate_function(sum, uint64)`.
 * Everything but the name comes from the type below.
 */
export function withCustomName<T extends DataType>(base: T, name: string, custom?: CustomTypeInfo): T {
	const type = Object.create(base) as T;
	Object.defineProperty(type, "name", { value: name, enumerable: true });
	Object.defineProperty(type, "baseName", { value: base.baseName });
	Object.defineProperty(type, "custom", { value: custom ?? { kind: "name" }, enumerable: true });
	return type;
}

export type CustomTypeInfo =
	| { kind: "name" }
	| { kind: "simple_aggregate_function"; functionName: string; parameters: readonly Value[]; argumentTypes: readonly DataType[] };

/** What was given to {@link withCustomName}. */
export function customInfo(type: DataType): CustomTypeInfo | undefined {
	return (type as { custom?: CustomTypeInfo }).custom;
}

export const types = {
	bool: new BoolType(),
	uint8: new IntegerType("uint8"),
	uint16: new IntegerType("uint16"),
	uint32: new IntegerType("uint32"),
	uint64: new IntegerType("uint64"),
	uint128: new IntegerType("uint128"),
	uint256: new IntegerType("uint256"),
	int8: new IntegerType("int8"),
	int16: new IntegerType("int16"),
	int32: new IntegerType("int32"),
	int64: new IntegerType("int64"),
	int128: new IntegerType("int128"),
	int256: new IntegerType("int256"),
	float32: new FloatType("float32"),
	float64: new FloatType("float64"),
	date: new DateType("date"),
	date32: new DateType("date32"),
	string: new StringType(),
	uuid: new UuidType(),
	ipv4: new Ipv4Type(),
	ipv6: new Ipv6Type(),
	nothing: new NothingType(),
	set: new SetType(),
} as const;

export const isInteger = (type: DataType): type is IntegerType => type instanceof IntegerType;
export const isFloat = (type: DataType): type is FloatType => type instanceof FloatType;
export const isDecimal = (type: DataType): type is DecimalType => type instanceof DecimalType;
export const isEnum = (type: DataType): type is EnumType => type instanceof EnumType;
export const isInterval = (type: DataType): type is IntervalType => type instanceof IntervalType;
export const isArray = (type: DataType): type is ArrayType => type instanceof ArrayType;
export const isTuple = (type: DataType): type is TupleType => type instanceof TupleType;
export const isMap = (type: DataType): type is MapType => type instanceof MapType;
export const isNullable = (type: DataType): type is NullableType => type instanceof NullableType;
export const isLowCardinality = (type: DataType): type is LowCardinalityType => type instanceof LowCardinalityType;
export const isVariant = (type: DataType): type is VariantType => type instanceof VariantType;
export const isDynamic = (type: DataType): type is DynamicType => type instanceof DynamicType;
export const isDateTime = (type: DataType): type is DateTimeType => type instanceof DateTimeType;
export const isDateTime64 = (type: DataType): type is DateTime64Type => type instanceof DateTime64Type;
export const isStringOrFixedString = (type: DataType): boolean => type.id === "string" || type.id === "fixed_string";
/** Integers, bool and floats. */
export const isNumber = (type: DataType): boolean => type.isNumber;
export const isDateOrDateTime = (type: DataType): boolean =>
	type.id === "date" || type.id === "date32" || type.id === "datetime" || type.id === "datetime64";

/** Takes `nullable` away, also inside of `low_cardinality`. */
export function removeNullable(type: DataType): DataType {
	if (isNullable(type)) return type.nested;
	if (isLowCardinality(type) && isNullable(type.nested)) return new LowCardinalityType(type.nested.nested);
	return type;
}

export function removeLowCardinality(type: DataType): DataType {
	return isLowCardinality(type) ? type.nested : type;
}

export function makeNullable(type: DataType): DataType {
	if (isNullable(type) || type.id === "variant" || type.id === "dynamic") return type;
	return new NullableType(type);
}

/** Makes a type nullable if it can be, looking into `low_cardinality`. */
export function makeNullableSafe(type: DataType): DataType {
	if (isLowCardinality(type)) return isNullable(type.nested) ? type : new LowCardinalityType(new NullableType(type.nested));
	return type.canBeNullable ? new NullableType(type) : type;
}

/** True if values can be null, also for `low_cardinality(nullable(…))`. */
export function canContainNull(type: DataType): boolean {
	return type.id === "nullable" || type.id === "variant" || type.id === "dynamic" || (isLowCardinality(type) && isNullable(type.nested));
}
