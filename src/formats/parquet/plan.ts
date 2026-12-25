import {
	type Column,
	type ColumnArray,
	type ColumnFixedString,
	type ColumnMap,
	type ColumnNullable,
	type ColumnString,
	type ColumnTuple,
	ColumnVector,
	type ColumnWide,
} from "../../columns/index.ts";
import { DbError } from "../../common/errors.ts";
import type {
	ArrayType,
	DataType,
	DateTime64Type,
	DecimalType,
	FixedStringType,
	LowCardinalityType,
	MapType,
	NullableType,
	TupleType,
	TypeId,
} from "../../types/index.ts";
import { decodeLowCardinality } from "../low-cardinality.ts";
import type { PlainValues } from "./encode.ts";
import {
	type ConvertedType,
	convertedTypes,
	type LogicalType,
	OPTIONAL,
	type PhysicalType,
	physicalTypes,
	REPEATED,
	REQUIRED,
	type SchemaElement,
} from "./metadata.ts";
import type { NumberKind } from "./statistics.ts";

/** How the columns of a query are laid out in a Parquet file. */

/** A column of the file. */
export interface LeafPlan {
	readonly path: string[];
	readonly physical: number;
	/** How numbers are compared for the statistics. */
	readonly order: NumberKind | undefined;
	readonly convert: (column: Column) => PlainValues;
}

export type Plan =
	| { readonly kind: "leaf"; readonly leaf: LeafPlan }
	| { readonly kind: "nullable"; readonly nested: Plan }
	| { readonly kind: "array"; readonly nested: Plan }
	| { readonly kind: "map"; readonly nested: Plan }
	| { readonly kind: "tuple"; readonly elements: readonly Plan[] };

export interface LayoutOptions {
	readonly stringAsString: boolean;
	readonly fixedStringAsFixedBytes: boolean;
	/** Without it Proton leaves the files to the Arrow library, which lays out some types in other ways. */
	readonly useCustomEncoder: boolean;
	/** The version of the format, which only the Arrow library looks at. */
	readonly version: "1.0" | "2.4" | "2.6" | "2.latest";
	/** Entries of lists are called `element` and not `item`. */
	readonly compliantNestedTypes: boolean;
}

type Mutable<T> = { -readonly [K in keyof T]: T[K] };
type Element = Mutable<SchemaElement>;

/** Numbers as words of 32 bits; smaller ones are made longer. */
function words(isFloat = false, wide = false): (column: Column) => PlainValues {
	return (column) => {
		const { data, size } = column as ColumnVector;
		const isWord = data.BYTES_PER_ELEMENT >= 4;
		const own = isWord
			? new Int32Array(data.buffer as ArrayBuffer, data.byteOffset, data.byteLength >> 2)
			: Int32Array.from(data as Int16Array);
		return { kind: "words", size, words: own, wide, isFloat };
	};
}

const bytesOf = (column: Column): { bytes: Uint8Array; size: number } => {
	const { data, size } = column as ColumnVector | ColumnWide;
	return { bytes: new Uint8Array(data.buffer, data.byteOffset, data.byteLength), size };
};

/** Numbers with their lowest byte first. */
const fixedBytes =
	(width: number) =>
	(column: Column): PlainValues => {
		const { bytes, size } = bytesOf(column);
		return { kind: "fixed", size, chars: bytes, width };
	};

/** Numbers with their highest byte first. */
const reversedBytes =
	(width: number) =>
	(column: Column): PlainValues => {
		const { bytes, size } = bytesOf(column);
		const chars = new Uint8Array(size * width);
		for (let at = 0; at < chars.length; at += width) for (let k = 0; k < width; k++) chars[at + k] = bytes[at + width - 1 - k]!;
		return { kind: "fixed", size, chars, width };
	};

const fixedTexts = (column: Column): PlainValues => {
	const { chars, width, size } = column as ColumnFixedString;
	return { kind: "fixed", size, chars, width };
};

const texts = (column: Column): PlainValues => {
	const { chars, offsets, size } = column as ColumnString;
	return { kind: "texts", size, chars, offsets };
};

const fixedAsTexts = (column: Column): PlainValues => {
	const { chars, width, size } = column as ColumnFixedString;
	const offsets = new Uint32Array(size + 1);
	for (let i = 1; i <= size; i++) offsets[i] = i * width;
	return { kind: "texts", size, chars, offsets };
};

const bits = (column: Column): PlainValues => ({ kind: "bits", size: column.size, bytes: (column as ColumnVector).data as Uint8Array });

interface Simple {
	readonly physical: PhysicalType;
	readonly converted?: ConvertedType;
	readonly logical?: LogicalType;
	readonly order: NumberKind;
	readonly convert: (column: Column) => PlainValues;
}

const int = (bitWidth: number, isSigned: boolean, wide = false): Simple => ({
	physical: wide ? "INT64" : "INT32",
	converted: `${isSigned ? "" : "U"}INT_${bitWidth}` as ConvertedType,
	logical: { integer: { bitWidth, isSigned } },
	order: `${isSigned ? "i" : "u"}${wide ? 64 : 32}`,
	convert: words(false, wide),
});

const simpleTypes: Readonly<Record<string, Simple>> = {
	bool: { physical: "BOOLEAN", order: "bool", convert: bits },
	uint8: int(8, false),
	uint16: int(16, false),
	uint32: int(32, false),
	uint64: int(64, false, true),
	int8: int(8, true),
	int16: int(16, true),
	int32: { physical: "INT32", order: "i32", convert: words() },
	int64: { physical: "INT64", order: "i64", convert: words(false, true) },
	float32: { physical: "FLOAT", order: "f32", convert: words(true) },
	float64: { physical: "DOUBLE", order: "f64", convert: words(true, true) },
	enum8: int(8, true),
	enum16: int(16, true),
	ipv4: int(32, false),
	date: int(16, false),
	datetime: int(32, false),
	date32: { physical: "INT32", converted: "DATE", logical: { date: {} }, order: "i32", convert: words() },
};

const timeUnits: Readonly<Record<number, { converted?: ConvertedType; unit: object }>> = {
	3: { converted: "TIMESTAMP_MILLIS", unit: { millis: {} } },
	6: { converted: "TIMESTAMP_MICROS", unit: { micros: {} } },
	9: { unit: { nanos: {} } },
};

/** Types of numbers that version 1.0 only has as longer ones. */
const unsignedWords: ReadonlySet<string> = new Set(["uint32", "ipv4", "datetime"]);

const longWords = (column: Column): PlainValues => {
	const { data, size } = column as ColumnVector;
	const long = new Int32Array(size * 2);
	for (let i = 0; i < size; i++) long[2 * i] = data[i] as number;
	return { kind: "words", size, words: long, wide: true, isFloat: false };
};

/** Turns times of a scale into those of another one. */
function scaledTimes({ scale, timeZone = "UTC" }: DateTime64Type, wanted: number): LeafPlan["convert"] {
	const write = words(false, true);
	if (scale === wanted) return write;
	const up = 10n ** BigInt(Math.max(0, (scale > 6 ? 9 : wanted) - scale));
	const highest = scale === 0 ? undefined : (2n ** 63n - 1n) / up;
	return (column) => {
		const { data, size } = column as ColumnVector;
		const out = new BigInt64Array(size);
		for (let i = 0; i < size; i++) {
			const value = data[i] as bigint;
			if (highest !== undefined && (value > highest || value < -highest)) throw new DbError("DECIMAL_OVERFLOW", "Decimal math overflow");
			out[i] = value * up;
			if (scale <= wanted) continue;
			if (out[i]! % 1000n !== 0n) {
				throw new DbError(
					"UNKNOWN_EXCEPTION",
					`Error while writing a table: Invalid: Casting from timestamp[ns, tz=${timeZone}] to timestamp[us] would lose data: ${out[i]}`,
				);
			}
			out[i]! /= 1000n;
		}
		return write(new ColumnVector("i64", out));
	};
}

const wideWidths: Readonly<Record<string, number>> = { uint128: 16, int128: 16, uint256: 32, int256: 32 };
const decimalWidths: Readonly<Record<string, number>> = { decimal32: 4, decimal64: 8, decimal128: 16, decimal256: 32 };

/** How error texts call types whose names do not begin so. */
const familyNames: Readonly<Partial<Record<TypeId, string>>> = {
	dynamic: "Dynamic",
	interval: "interval",
	json: "object",
};

/** Finds out how columns are laid out, and collects the elements of the schema on the way. */
export class Layout {
	readonly #options: LayoutOptions;
	readonly schema: Element[] = [];

	constructor(options: LayoutOptions, columns: number) {
		this.#options = options;
		this.schema.push({ name: "schema", childCount: columns });
	}

	/** Adds a column; `path` holds the names around it. */
	add(type: DataType, name: string): Plan {
		switch (type.id) {
			case "nullable":
				return this.#nullable((type as NullableType).nested, name);
			case "array": {
				this.schema.push({
					repetition: REQUIRED,
					name,
					childCount: 1,
					convertedType: convertedTypes.indexOf("LIST"),
					logicalType: { list: {} },
				});
				this.schema.push({ repetition: REPEATED, name: "list", childCount: 1 });
				const { useCustomEncoder, compliantNestedTypes } = this.#options;
				const element = useCustomEncoder || compliantNestedTypes ? "element" : "item";
				return { kind: "array", nested: prefixed(this.add((type as ArrayType).nested, element), name, "list") };
			}
			case "tuple": {
				const { elements, names } = type as TupleType;
				this.schema.push({ repetition: REQUIRED, name, childCount: elements.length });
				return { kind: "tuple", elements: elements.map((element, i) => prefixed(this.add(element, names[i]!), name)) };
			}
			case "map": {
				const { key, value } = type as MapType;
				this.schema.push({
					repetition: REQUIRED,
					name,
					childCount: 1,
					convertedType: convertedTypes.indexOf("MAP"),
					logicalType: { map: {} },
				});
				this.schema.push({
					repetition: REPEATED,
					name: "key_value",
					childCount: 2,
					convertedType: convertedTypes.indexOf("MAP_KEY_VALUE"),
				});
				const elements = [this.add(key, "key"), this.add(value, "value")];
				return { kind: "map", nested: { kind: "tuple", elements: elements.map((element) => prefixed(element, name, "key_value")) } };
			}
			case "low_cardinality": {
				const { nested } = type as LowCardinalityType;
				return nested.id === "nullable" ? this.#nullable((nested as NullableType).nested, name) : this.#leaf(nested, name);
			}
			default:
				return this.#leaf(type, name);
		}
	}

	#nullable(nested: DataType, name: string): Plan {
		const place = this.schema.length;
		const plan = this.add(nested, name);
		const element = this.schema[place]!;
		if (element.repetition === REQUIRED) {
			element.repetition = OPTIONAL;
			return { kind: "nullable", nested: plan };
		}
		this.schema.splice(place, 0, { repetition: OPTIONAL, name: "nullable", childCount: 1 });
		return { kind: "nullable", nested: prefixed(plan, "nullable.") };
	}

	#leaf(type: DataType, name: string): Plan {
		const add = (
			physical: PhysicalType,
			convert: LeafPlan["convert"],
			element: Partial<Element> = {},
			order: NumberKind | undefined = undefined,
			converted: ConvertedType | undefined = undefined,
		): Plan => {
			const number = physicalTypes.indexOf(physical);
			this.schema.push({
				type: number,
				repetition: REQUIRED,
				name,
				...(converted && { convertedType: convertedTypes.indexOf(converted) }),
				...element,
			});
			return { kind: "leaf", leaf: { path: [name], physical: number, order, convert } };
		};
		const { id } = type;
		const { useCustomEncoder, version } = this.#options;
		const simple = simpleTypes[id];
		if (!useCustomEncoder && version === "1.0" && unsignedWords.has(id)) return add("INT64", longWords, {}, "i64");
		if (simple)
			return add(simple.physical, simple.convert, simple.logical && { logicalType: simple.logical }, simple.order, simple.converted);
		if (id === "datetime64") {
			let { scale } = type as DateTime64Type;
			if (!useCustomEncoder) {
				scale = Math.min(Math.max(3, Math.ceil(scale / 3) * 3), version === "1.0" || version === "2.4" ? 6 : 9);
			}
			const found = timeUnits[scale];
			const logicalType: LogicalType = { timestamp: { isAdjustedToUtc: true, unit: found?.unit ?? {} } };
			const convert = useCustomEncoder ? words(false, true) : scaledTimes(type as DateTime64Type, scale);
			return add("INT64", convert, found && { logicalType }, "i64", found?.converted);
		}
		if (id === "string" || id === "fixed_string") {
			if (id === "fixed_string" && this.#options.fixedStringAsFixedBytes) {
				return add("FIXED_LEN_BYTE_ARRAY", fixedTexts, { typeLength: (type as FixedStringType).width });
			}
			const convert = id === "string" ? texts : fixedAsTexts;
			if (!this.#options.stringAsString) return add("BYTE_ARRAY", convert);
			return add("BYTE_ARRAY", convert, { logicalType: { string: {} } }, undefined, "UTF8");
		}
		if (id === "ipv6") return add("FIXED_LEN_BYTE_ARRAY", fixedTexts, { typeLength: 16 });
		const wide = wideWidths[id];
		if (wide) return add("FIXED_LEN_BYTE_ARRAY", fixedBytes(wide), { typeLength: wide });
		const width = decimalWidths[id];
		if (width) {
			const { precision, scale } = type as DecimalType;
			const logicalType: LogicalType = { decimal: { scale, precision } };
			return add("FIXED_LEN_BYTE_ARRAY", reversedBytes(width), { typeLength: width, scale, precision, logicalType }, undefined, "DECIMAL");
		}
		throw new DbError(
			"UNKNOWN_TYPE",
			`Internal type '${familyNames[id] ?? type.name.split("(")[0]}' of column '${name}' is not supported for conversion into Parquet data format.`,
		);
	}
}

/** Puts names before the paths of all columns of a plan. */
function prefixed(plan: Plan, ...names: string[]): Plan {
	if (plan.kind === "leaf") plan.leaf.path.unshift(...names);
	else if (plan.kind === "tuple") for (const element of plan.elements) prefixed(element, ...names);
	else prefixed(plan.nested, ...names);
	return plan;
}

/** The levels that lead to the rows of a column. */
export interface ColumnLevels {
	/** The entries that have the highest level are the rows of the column. */
	readonly definitions: Uint8Array | undefined;
	readonly repetitions: Uint8Array | undefined;
	readonly maxDefinition: number;
	readonly maxRepetition: number;
}

export interface LeafData extends ColumnLevels {
	readonly leaf: LeafPlan;
	readonly column: Column;
}

export const noLevels: ColumnLevels = { definitions: undefined, repetitions: undefined, maxDefinition: 0, maxRepetition: 0 };

function deeper(levels: number): number {
	if (levels < 255) return levels + 1;
	throw new DbError(
		"TOO_DEEP_RECURSION",
		"Column has more than 255 levels of nested Array/Nullable. Impressive! Unfortunately, this is not supported by this Parquet encoder (but is supported by Parquet, if you really need this for some reason).",
	);
}

function belowNulls(nulls: Uint8Array, levels: ColumnLevels): ColumnLevels {
	const { definitions: outer, maxDefinition: open } = levels;
	const maxDefinition = deeper(open);
	const definitions = new Uint8Array(outer ? outer.length : nulls.length);
	if (outer)
		for (let i = 0, row = 0; i < outer.length; i++) definitions[i] = outer[i] === open && nulls[row++] === 0 ? maxDefinition : outer[i]!;
	else for (let i = 0; i < nulls.length; i++) definitions[i] = nulls[i] === 0 ? 1 : 0;
	return { ...levels, definitions, maxDefinition };
}

function belowLists({ offsets, size }: ColumnArray, levels: ColumnLevels): ColumnLevels {
	const { definitions: outer, repetitions: before, maxDefinition: open } = levels;
	const maxDefinition = deeper(open);
	const maxRepetition = levels.maxRepetition + 1;
	const entries = outer ? outer.length : size;
	let empty = 0;
	for (let row = 0; row < size; row++) if (offsets[row] === offsets[row + 1]) empty++;
	const count = offsets[size]! - offsets[0]! + empty + (entries - size);
	const definitions = new Uint8Array(count);
	const repetitions = new Uint8Array(count);
	let at = 0;
	for (let i = 0, row = 0; i < entries; i++) {
		const level = outer ? outer[i]! : 0;
		repetitions[at] = before ? before[i]! : 0;
		if (level !== open) {
			definitions[at++] = level;
			continue;
		}
		const length = offsets[row + 1]! - offsets[row]!;
		row++;
		if (length === 0) {
			definitions[at++] = level;
			continue;
		}
		definitions.fill(maxDefinition, at, at + length);
		repetitions.fill(maxRepetition, at + 1, at + length);
		at += length;
	}
	return { definitions, repetitions, maxDefinition, maxRepetition };
}

/** Splits a column into the columns that the file has for it. */
export function* leavesOf(plan: Plan, column: Column, levels: ColumnLevels): Generator<LeafData> {
	switch (plan.kind) {
		case "leaf":
			yield { ...levels, leaf: plan.leaf, column };
			return;
		case "nullable": {
			const { nested, nulls } = decodeLowCardinality(column) as ColumnNullable;
			let present = 0;
			const mask = new Uint8Array(nulls.length);
			for (let i = 0; i < nulls.length; i++) if (nulls[i] === 0) present += mask[i] = 1;
			const kept = present === nulls.length ? nested : nested.filter(mask, present);
			yield* leavesOf(plan.nested, kept, belowNulls(nulls, levels));
			return;
		}
		case "array":
		case "map": {
			const list = plan.kind === "map" ? ((column as ColumnMap).nested as ColumnArray) : (column as ColumnArray);
			const { offsets, data, size } = list;
			const start = offsets[0]!;
			const end = offsets[size]!;
			const entries = start === 0 && end === data.size ? data : data.slice(start, end);
			yield* leavesOf(plan.nested, entries, belowLists(list, levels));
			return;
		}
		default:
			for (const [i, element] of plan.elements.entries()) yield* leavesOf(element, (column as ColumnTuple).elements[i]!, levels);
	}
}

export const fullLeaf = (column: Column): Column => (isLowCardinalityColumn(column) ? decodeLowCardinality(column) : column);
const isLowCardinalityColumn = (column: Column): boolean => column.kind === "low_cardinality";
