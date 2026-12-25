/** What all functions for quantiles have in common: their levels, the types of arguments and results, and how they are registered. */
import type { ArrayBuilder, Column, ColumnBuilder, ColumnVector, Value } from "../columns/index.ts";
import type { ByteReader, ByteWriter } from "../common/bytes.ts";
import { DbError, fail } from "../common/errors.ts";
import { ArrayType, type DataType, type TupleType, types } from "../types/index.ts";
import type { AggregateFunction } from "./aggregate-function.ts";
import { floatToInt64, floatToUInt64, numericWidth } from "./numbers.ts";
import { BoundAggregate, type Call, defineAggregate, numberParameter, wrongCount } from "./support.ts";
import { numberWords } from "./unique-hashes.ts";
import { isFloatKind, type NumberKind, type NumberValue, numberKindOf, zeroOf } from "./value-list.ts";

export interface Levels {
	readonly levels: Float64Array;
	/** The numbers of the levels from the lowest to the highest. */
	readonly order: readonly number[];
}

/** `p90` and such have a fixed level, whatever their parameter says. */
const fixedLevels: Record<string, number> = { p90: 0.9, p95: 0.95, p99: 0.99 };

function levelsOf(name: string, parameters: readonly Value[], many: boolean): Levels {
	if (parameters.length === 0 && many) {
		return wrongCount("Aggregate function for calculation of multiple quantiles require at least one parameter");
	}
	const levels = parameters.map((parameter) => {
		const level = numberParameter(parameter);
		if (!(level >= 0 && level <= 1)) fail("PARAMETER_OUT_OF_BOUND", "Quantile level is out of range [0..1]");
		return level;
	});
	if (levels.length === 0) levels.push(0.5);
	if (levels.length > 1 && !many) wrongCount(`Aggregate function ${name} require one parameter or less`);
	if (name in fixedLevels) levels[0] = fixedLevels[name]!;
	return { levels: Float64Array.from(levels), order: levels.map((_, i) => i).sort((a, b) => levels[a]! - levels[b]! || a - b) };
}

/** Results are floats, or values of the type of the argument. */
export type QuantileResult = "float64" | "float32" | "value";

export interface QuantileOptions {
	readonly name: string;
	readonly many: boolean;
	readonly argumentTypes: readonly DataType[];
	readonly parameters: readonly Value[];
	readonly result: QuantileResult;
}

/** Base of the functions for one level and for many. */
export abstract class QuantileFunction<S> extends BoundAggregate<S> {
	readonly resultType: DataType;
	/** How the values of the first argument are held. */
	readonly kind: NumberKind;
	/** Whether results are of the type of the argument. */
	readonly returnsValues: boolean;
	readonly many: boolean;
	readonly levels: Levels;
	/** Makes a result from a float. */
	protected readonly fromFloat: (value: number) => NumberValue;
	/** The name of the function for many levels. */
	readonly #fusedName: string;

	constructor({ name, many, argumentTypes, parameters, result }: QuantileOptions) {
		super(name, argumentTypes, parameters);
		const valueType = argumentTypes[0]!;
		this.many = many;
		this.kind = numberKindOf(valueType);
		this.returnsValues = result === "value";
		this.fromFloat = result === "value" ? floatToValue(valueType) : (value) => value;
		const type = result === "value" ? valueType : types[result];
		this.resultType = many ? new ArrayType(type) : type;
		this.levels = levelsOf(name, parameters, many);
		this.#fusedName = name.replace(/^quantile(?!s)/, "quantiles");
	}

	/** Those for one level and for many can read each other's states, with any levels. */
	override get stateKey(): string {
		return `${this.#fusedName}(${this.argumentTypes.map((type) => type.baseName).join(", ")})`;
	}

	/** The quantile of one level. */
	protected abstract one(state: S, level: number): NumberValue;
	/** The quantiles of all levels in their order. */
	protected abstract all(state: S, levels: Levels): NumberValue[];

	/** What there is without values: nan, where results can be that. */
	protected get nothing(): NumberValue {
		return !this.returnsValues || isFloatKind(this.kind) ? Number.NaN : zeroOf(this.kind);
	}

	result(state: S, output: ColumnBuilder): void {
		if (!this.many) {
			output.append(this.one(state, this.levels.levels[0]!));
			return;
		}
		const array = output as ArrayBuilder;
		for (const value of this.all(state, this.levels)) array.data.append(value);
		array.commit();
	}
}

/** Calls `take` for each level from the lowest to the highest and puts the results in the order of the levels. */
export function eachLevel({ levels, order }: Levels, take: (level: number) => NumberValue): NumberValue[] {
	const results = new Array<NumberValue>(levels.length);
	for (const index of order) results[index] = take(levels[index]!);
	return results;
}

/** Makes values of a type from floats by cutting off what comes after the point. */
function floatToValue(type: DataType): (value: number) => NumberValue {
	switch (numberKindOf(type)) {
		case "u16":
			return (value) => Math.trunc(value) & 0xffff;
		case "u32":
			return (value) => Math.trunc(value) >>> 0;
		case "i32":
			return (value) => Math.trunc(value) | 0;
		case "i64":
			return floatToInt64;
		case "f32":
		case "f64":
			return (value) => value;
		default:
			return (value) => BigInt(Math.trunc(value));
	}
}

/** The name of the column of a type, as messages call it. */
function columnName(type: DataType): string {
	if (type.id === "array") return `array(${columnName((type as ArrayType).nested)})`;
	if (type.id === "tuple") return `tuple(${(type as TupleType).elements.map(columnName).join(", ")})`;
	if (type.id === "bool") return "uint8";
	if (type.id === "date") return "uint16";
	if (type.id === "date32") return "int32";
	if (type.id === "datetime") return "uint32";
	if (type.id.startsWith("enum")) return type.id.replace("enum", "int");
	return /^(decimal|datetime64)/.test(type.id) ? type.id : type.name;
}

/** The second argument as unsigned integers with 64 bits, two words for each row (`getUInt`). */
export function unsignedWords(type: DataType, column: Column): Int32Array {
	const width = numericWidth(type);
	const isNumber = width > 0 || /^(date|date32|datetime|interval.*)$/.test(type.id);
	if (!isNumber) {
		if (/^(ipv4|ipv6|uuid)$/.test(type.id)) fail("NOT_IMPLEMENTED", `Cannot get the value of ${type.id} as uint`);
		fail("NOT_IMPLEMENTED", `Method getUInt is not supported for ${columnName(type)}`);
	}
	if (width <= 8 && !type.id.startsWith("float")) return numberWords(column, true);
	const { data } = column as ColumnVector;
	const { size } = column;
	const integers = new BigUint64Array(size);
	if (width <= 8) for (let i = 0; i < size; i++) integers[i] = floatToUInt64(data[i] as number);
	else for (let i = 0; i < size; i++) integers[i] = data[(i * width) / 8] as bigint;
	return new Int32Array(integers.buffer);
}

/** The values of a column as floats of 32 bits, rounded once. */
export function singlesOf(column: Column): Float32Array {
	const { data, kind } = column as ColumnVector;
	if (data instanceof Float32Array) return data;
	if (kind !== "u64" && kind !== "i64") return new Float32Array(data as Float64Array);
	const words = new Int32Array(data.buffer, data.byteOffset, data.length * 2);
	const singles = new Float32Array(data.length);
	for (let i = 0; i < singles.length; i++) {
		let low = words[2 * i]!;
		const top = kind === "i64" ? words[2 * i + 1]! : words[2 * i + 1]! >>> 0;
		// a double has no room for all bits; one that stands for the lowest of them keeps the second rounding right
		if ((top >= 0x200000 || top < -0x200000) && (low & 0x7ff) !== 0) low = (low & ~0x7ff) | 0x800;
		singles[i] = top * 4294967296 + (low >>> 0);
	}
	return singles;
}

/** Which types the functions for quantiles take, besides plain numbers, dates and times. */
export interface QuantileTypes {
	readonly decimals?: boolean;
	readonly wide?: boolean;
}

function checkValueType(name: string, type: DataType, { decimals, wide }: QuantileTypes): void {
	const { id } = type;
	const width = id.startsWith("enum") ? 0 : numericWidth(type);
	const isKnown =
		(width > 0 && (width <= 8 || wide)) ||
		id === "date" ||
		id === "datetime" ||
		(decimals && (id === "datetime64" || id.startsWith("decimal")));
	if (!isKnown) fail("ILLEGAL_TYPE_OF_ARGUMENT", `Illegal type ${type.name} of argument for aggregate function ${name}`);
}

export interface QuantileFamily extends QuantileTypes {
	/** The name of the function for one level, which starts with `quantile`. */
	readonly name: string;
	readonly aliases?: string;
	/** The function also needs a second argument. */
	readonly second?: boolean;
	/** Without arguments, some of these functions fail with a code of their own. */
	readonly fewArguments?: boolean;
	/** What results are for plain numbers; for dates, times and decimals they are values. */
	readonly result: QuantileResult;
	/** Results are floats for all arguments. */
	readonly alwaysFloat?: boolean;
	/** The function for many levels gives null and no array if all rows are null. */
	readonly strict?: boolean;
	make(options: QuantileOptions): AggregateFunction;
}

/** Registers a function for one level and the one for many. */
export function defineQuantiles(family: QuantileFamily): void {
	defineQuantile(family.name, family);
	defineQuantile(family.name.replace("quantile", "quantiles"), family);
}

export function defineQuantile(name: string, family: QuantileFamily): void {
	const many = name.startsWith("quantiles");
	const make = ({ name: used, types: argumentTypes, parameters }: Call): AggregateFunction => {
		const [type] = argumentTypes;
		if (!type) {
			const code = family.fewArguments ? "TOO_FEW_ARGUMENTS_FOR_FUNCTION" : "NUMBER_OF_ARGUMENTS_DOESNT_MATCH";
			throw new DbError(code, `Aggregate function ${used} requires at least one argument`);
		}
		checkValueType(used, type, family);
		// Proton reads what is not there
		if (family.second && argumentTypes.length === 1) wrongCount(`Aggregate function ${used} requires two arguments`);
		const result = family.alwaysFloat || numericWidth(type) > 0 ? family.result : "value";
		return family.make({ name, many, argumentTypes, parameters, result });
	};
	defineAggregate(name, make, {
		defaultWhenEmpty: many && !family.strict,
		...(family.aliases && !many ? { aliases: family.aliases } : {}),
	});
}

/** Integers below 2^53 with 64 bits. */
export function writeSize(output: ByteWriter, size: number): void {
	output.u32(size % 4294967296);
	output.u32(Math.floor(size / 4294967296));
}

export function readSize(input: ByteReader): number {
	const low = input.u32();
	return input.u32() * 4294967296 + low;
}
