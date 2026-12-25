import type {
	ArrayBuilder,
	ColumnBuilder,
	LowCardinalityBuilder,
	MapBuilder,
	NullableBuilder,
	ObjectBuilder,
	StringBuilder,
	TupleBuilder,
	VariantBuilder,
	VectorKind,
	WideKind,
} from "../columns/index.ts";
import { comparePaths, emptyDynamic, vectorWidth } from "../columns/index.ts";
import type { ByteString } from "../common/bstr.ts";
import { ByteReader, ByteWriter } from "../common/bytes.ts";
import { DbError } from "../common/errors.ts";
import { floatToWide } from "../functions/core/extended.ts";
import {
	ArrayType,
	type DataType,
	type DateTime64Type,
	type DecimalType,
	type EnumType,
	type FixedStringType,
	isLowCardinality,
	isNullable,
	JsonType,
	type LowCardinalityType,
	type MapType,
	NullableType as Nullable,
	type NullableType,
	removeNullable,
	TupleType,
	types,
	type VariantType,
} from "../types/index.ts";
import type { BaseSerialization } from "./base.ts";
import { sharedDataSettings, typeNamed, writeDynamicValue } from "./dynamic.ts";
import type { FormatSettings } from "./format-settings.ts";
import {
	finishJsonType,
	inferNumberFromText,
	inferTime,
	isCompleteType,
	JsonInference,
	nullableEverywhere,
	typesAreEqual,
	unifyTypes,
} from "./infer-type.ts";
import { type JsonDocument, JsonKind } from "./json-document.ts";
import { appendWhole } from "./number.ts";
import { fitsInteger, readDecimal, readFloat, type Whole } from "./read-number.ts";
import { textOrder } from "./variant.ts";
import { float64Text, writeBigInteger, writeInteger, writeJsonString } from "./write-text.ts";

/** Puts values of JSON documents into columns. */

export interface JsonInsertOptions {
	/** Takes true and false for integers. */
	readonly boolsAsIntegers: boolean;
	/** Elements of arrays and the like that do not fit their type become its default value. */
	readonly defaultForInvalid: boolean;
	/** Takes values of other types, such as numbers for strings. */
	readonly convert: boolean;
}

export const defaultInsertOptions: JsonInsertOptions = { boolsAsIntegers: true, defaultForInvalid: false, convert: true };

/** Why a value could not be used. Some reasons are kept if there is one already. */
export interface JsonProblem {
	text: string;
}

/** Appends value `index` of a document; appends nothing and gives false if it does not fit. */
export type JsonInserter = (
	output: ColumnBuilder,
	document: JsonDocument,
	index: number,
	options: JsonInsertOptions,
	settings: FormatSettings,
	problem: JsonProblem,
) => boolean;

type Lookup = (type: DataType) => BaseSerialization;

/** Writes a value as JSON without spaces. */
export function writeJsonValue(document: JsonDocument, index: number, output: ByteWriter, settings: FormatSettings): void {
	switch (document.kind(index)) {
		case JsonKind.null:
			output.text("null");
			break;
		case JsonKind.false:
			output.text("false");
			break;
		case JsonKind.true:
			output.text("true");
			break;
		case JsonKind.int:
		case JsonKind.uint: {
			const value = document.integer(index);
			if (typeof value === "number") writeInteger(output, value);
			else writeBigInteger(output, value);
			break;
		}
		case JsonKind.double:
			output.text(float64Text(document.number(index)));
			break;
		case JsonKind.string:
			writeText(document, index, output, settings);
			break;
		case JsonKind.array: {
			let separator = 91;
			for (let i = index + 1, end = document.next(index); i < end; i = document.next(i)) {
				output.u8(separator);
				separator = 44;
				writeJsonValue(document, i, output, settings);
			}
			if (separator === 91) output.u8(91);
			output.u8(93);
			break;
		}
		case JsonKind.object: {
			let separator = 123;
			for (let i = index + 1, end = document.next(index); i < end; i = document.next(i + 1)) {
				output.u8(separator);
				separator = 44;
				writeText(document, i, output, settings);
				output.u8(58);
				writeJsonValue(document, i + 1, output, settings);
			}
			if (separator === 123) output.u8(123);
			output.u8(125);
		}
	}
}

function writeText(document: JsonDocument, index: number, output: ByteWriter, settings: FormatSettings): void {
	const { bytes, start, end } = document.bytes(index);
	writeJsonString(output, bytes, start, end, settings.json.escapeSlashes);
}

export function jsonValueText(document: JsonDocument, index: number, settings: FormatSettings): ByteString {
	const output = new ByteWriter();
	writeJsonValue(document, index, output, settings);
	return output.toString();
}

/** A double in the form that messages have: 16 digits before an exponent is used. */
function doubleInMessage(value: number): string {
	const [digits, exponent] = value.toExponential().split("e") as [string, string];
	const power = Number(exponent);
	if (power >= -4 && power < 16) return Object.is(value, -0) ? "-0" : value.toString();
	return `${digits}e${power < 0 ? "-" : "+"}${String(Math.abs(power)).padStart(2, "0")}`;
}

const isInteger = (kind: JsonKind): boolean => kind === JsonKind.int || kind === JsonKind.uint;
const isBool = (kind: JsonKind): boolean => kind === JsonKind.true || kind === JsonKind.false;

function fail(problem: JsonProblem, text: string): false {
	problem.text = text;
	return false;
}

/** Wraps what is the same for most types: null gives the default value if the settings say so, and else is an error. */
function orNull(nullProblem: string | undefined, insert: JsonInserter): JsonInserter {
	return (output, document, index, options, settings, problem) => {
		if (document.kind(index) !== JsonKind.null) return insert(output, document, index, options, settings, problem);
		if (!settings.nullAsDefault) {
			return nullProblem === undefined ? insert(output, document, index, options, settings, problem) : fail(problem, nullProblem);
		}
		output.appendDefault();
		return true;
	};
}

function cannotRead(name: string, document: JsonDocument, index: number, settings: FormatSettings, problem: JsonProblem): false {
	return fail(problem, `cannot read ${name} value from JSON element: ${jsonValueText(document, index, settings)}`);
}

function readerOf(document: JsonDocument, index: number): ByteReader {
	const { bytes, start, end } = document.bytes(index);
	return new ByteReader(bytes, start, end);
}

/** A double without what is behind the point, if it is in the range of an integer type. */
function wholeOf(value: number, bits: number, signed: boolean): Whole | undefined {
	const limit = 2 ** (signed ? bits - 1 : bits);
	if (bits <= 32 ? value > limit - 1 : value >= limit) return undefined;
	if (value < (signed ? -limit : 0)) return undefined;
	return bits > 64 ? floatToWide(value, false) : Number.isSafeInteger(Math.trunc(value)) ? Math.trunc(value) : BigInt(value);
}

function integerInserter(type: DataType & { readonly kind: VectorKind | WideKind }, serialization: BaseSerialization): JsonInserter {
	const { kind } = type;
	const bits = vectorWidth[kind] * 8;
	const signed = kind.startsWith("i");
	const isBoolType = type.id === "bool";
	const name = isBoolType ? "uint8" : type.id;
	const append = (output: ColumnBuilder, value: Whole): true => {
		appendWhole(output, isBoolType ? Number(Number(value) !== 0) : value, kind);
		return true;
	};
	return orNull(`cannot parse ${name} value from null`, (output, document, index, options, settings, problem) => {
		const element = document.kind(index);
		if (isBoolType && !options.convert) return isBool(element) && append(output, element === JsonKind.true ? 1 : 0);
		switch (element) {
			case JsonKind.int:
			case JsonKind.uint: {
				const value = document.integer(index);
				if (fitsInteger(value, bits, signed)) return append(output, value);
				return fail(problem, `cannot convert ${element === JsonKind.int ? "Int64" : "UInt64"} value ${value} to ${name}`);
			}
			case JsonKind.double: {
				const value = options.convert ? wholeOf(document.number(index), bits, signed) : undefined;
				if (value !== undefined) return append(output, value);
				return fail(problem, `cannot convert double value ${doubleInMessage(document.number(index))} to ${name}`);
			}
			case JsonKind.true:
			case JsonKind.false:
				if ((options.boolsAsIntegers || isBoolType) && options.convert) return append(output, element === JsonKind.true ? 1 : 0);
				return fail(problem, `cannot convert bool value to ${name}`);
			case JsonKind.string: {
				if (!options.convert) break;
				const target = isBoolType ? serialization.type.builder(1) : output;
				if (serialization.parse("plain", readerOf(document, index), target, settings, false)) {
					return !isBoolType || append(output, target.finish().get(0) as number);
				}
				const input = readerOf(document, index);
				const double = readFloat(input, false, false);
				const value = double !== undefined && input.atEnd ? wholeOf(double, bits, signed) : undefined;
				if (value !== undefined) return append(output, value);
				return fail(problem, `cannot parse ${name} value here: "${document.string(index)}"`);
			}
		}
		return problem.text === "" ? cannotRead(name, document, index, settings, problem) : false;
	});
}

function floatInserter(type: DataType): JsonInserter {
	const single = type.id === "float32";
	const name = type.id;
	return orNull(`cannot parse ${name} value from null`, (output, document, index, options, settings, problem) => {
		const element = document.kind(index);
		switch (element) {
			case JsonKind.int:
			case JsonKind.uint:
			case JsonKind.double:
				output.append(document.number(index));
				return true;
			case JsonKind.true:
			case JsonKind.false:
				return fail(problem, `cannot convert bool value to ${name}`);
			case JsonKind.string: {
				if (!options.convert) break;
				const input = readerOf(document, index);
				const value = readFloat(input, single, false);
				if (value === undefined || !input.atEnd) return fail(problem, `cannot parse ${name} value here: "${document.string(index)}"`);
				output.append(value);
				return true;
			}
		}
		return problem.text === "" ? cannotRead(name, document, index, settings, problem) : false;
	});
}

const insertString: JsonInserter = orNull("cannot parse String value from null", (output, document, index, options, settings) => {
	const text = output as StringBuilder;
	if (document.kind(index) === JsonKind.string) {
		const { bytes, start, end } = document.bytes(index);
		text.appendBytes(bytes, start, end);
		return true;
	}
	if (!options.convert) return false;
	text.append(jsonValueText(document, index, settings));
	return true;
});

function fixedStringInserter({ width }: FixedStringType): JsonInserter {
	return orNull("cannot parse FixedString value from null", (output, document, index, options, settings, problem) => {
		const isText = document.kind(index) === JsonKind.string;
		if (!isText && !options.convert) return false;
		const text = isText ? document.string(index) : jsonValueText(document, index, settings);
		if (text.length > width) return fail(problem, `too large string for FixedString(${width}): ${text}`);
		output.append(text);
		return true;
	});
}

/** Types that are only read from strings, and need all of them. */
function textInserter(name: string, serialization: BaseSerialization, fromNumber?: JsonInserter): JsonInserter {
	return orNull(undefined, (output, document, index, options, settings, problem) => {
		if (document.kind(index) !== JsonKind.string) {
			if (fromNumber) return fromNumber(output, document, index, options, settings, problem);
			return cannotRead(name, document, index, settings, problem);
		}
		if (serialization.parse("plain", readerOf(document, index), output, settings, false)) return true;
		return fail(problem, `cannot parse ${name} value here: ${document.string(index)}`);
	});
}

const insertTimeNumber: JsonInserter = (output, document, index, options, settings, problem) => {
	if (document.kind(index) !== JsonKind.uint || !options.convert) return cannotRead("DateTime", document, index, settings, problem);
	output.append(Number(BigInt.asUintN(32, BigInt(document.integer(index)))));
	return true;
};

/** A number of a document as a decimal without its point. Throws if it is too large for the numbers behind the type. */
function decimalOf(document: JsonDocument, index: number, scale: number, bits: number): bigint {
	const overflow = (more = ""): DbError => new DbError("DECIMAL_OVERFLOW", `decimal convert overflow${more}`);
	if (document.kind(index) === JsonKind.double) {
		const scaled = document.number(index) * 10 ** scale;
		const limit = 2 ** (bits - 1);
		if (scaled <= -limit || scaled >= limit) throw overflow(". float is out of decimal range");
		return bits > 64 ? floatToWide(scaled, false) : BigInt(Math.trunc(scaled));
	}
	const value = BigInt(document.integer(index)) * 10n ** BigInt(scale);
	if (BigInt.asIntN(bits, value) !== value) throw overflow();
	return value;
}

function decimalInserter(type: DecimalType): JsonInserter {
	const bits = vectorWidth[type.kind] * 8;
	const mostDigits = { 32: 9, 64: 18, 128: 38, 256: 76 }[bits]!;
	return (output, document, index, _options, settings, problem) => {
		const kind = document.kind(index);
		if (document.isNumber(index)) {
			appendWhole(output, decimalOf(document, index, type.scale, bits), type.kind);
			return true;
		}
		if (kind === JsonKind.string) {
			const value = readDecimal(readerOf(document, index), mostDigits, type.scale, false, true);
			if (value === undefined) return fail(problem, `cannot parse Decimal value here: ${document.string(index)}`);
			appendWhole(output, value, type.kind);
			return true;
		}
		if (kind !== JsonKind.null) return cannotRead("Decimal", document, index, settings, problem);
		if (!settings.nullAsDefault) return fail(problem, "cannot convert null to Decimal value");
		output.appendDefault();
		return true;
	};
}

function ticksInserter(type: DateTime64Type, serialization: BaseSerialization): JsonInserter {
	return textInserter("DateTime64", serialization, (output, document, index, options, settings, problem) => {
		if (!options.convert) return false;
		if (!document.isNumber(index)) return cannotRead("DateTime64", document, index, settings, problem);
		output.append(decimalOf(document, index, type.scale, 64));
		return true;
	});
}

function enumInserter(type: EnumType): JsonInserter {
	const names = new Map(type.values);
	const values = new Set(names.values());
	return orNull("cannot convert null to Enum value", (output, document, index, _options, settings, problem) => {
		const kind = document.kind(index);
		if (!isInteger(kind) && kind !== JsonKind.string) return cannotRead("Enum", document, index, settings, problem);
		const key = kind === JsonKind.string ? document.string(index) : document.integer(index);
		const value = typeof key === "string" ? names.get(key) : values.has(key as number) ? (key as number) : undefined;
		if (value === undefined) return fail(problem, `cannot convert value ${key} to enum: there is no such value in enum`);
		output.append(value);
		return true;
	});
}

/** Takes back what was added to a builder since it had `size` rows. */
function cutTo(output: ColumnBuilder, size: number): void {
	if (output.size > size) output.pop(output.size - size);
}

function arrayInserter(nested: JsonInserter): JsonInserter {
	return orNull(undefined, (output, document, index, options, settings, problem) => {
		if (document.kind(index) !== JsonKind.array) return cannotRead("Array", document, index, settings, problem);
		const { data } = output as ArrayBuilder;
		const { size } = data;
		let hasValid = false;
		for (let i = index + 1, end = document.next(index); i < end; i = document.next(i)) {
			if (nested(data, document, i, options, settings, problem)) hasValid = true;
			else if (options.defaultForInvalid) data.appendDefault();
			else {
				cutTo(data, size);
				return false;
			}
		}
		if (data.size !== size && !hasValid) {
			cutTo(data, size);
			return false;
		}
		(output as ArrayBuilder).commit();
		return true;
	});
}

function tupleInserter(nested: readonly JsonInserter[], names: readonly string[] | undefined): JsonInserter {
	const places = names && new Map(names.map((name, i) => [name, i]));
	return orNull(undefined, (output, document, index, options, settings, problem) => {
		const kind = document.kind(index);
		if (kind !== JsonKind.array && kind !== JsonKind.object) return cannotRead("Tuple", document, index, settings, problem);
		const { elements, size } = output as TupleBuilder;
		let hasValid = false;
		const insert = (place: number, i: number, label: string): boolean => {
			if (nested[place]!(elements[place]!, document, i, options, settings, problem)) hasValid = true;
			else if (!options.defaultForInvalid) {
				for (const element of elements) cutTo(element, size);
				problem.text += ` (during reading tuple ${label})`;
				return false;
			}
			return true;
		};
		const isObject = kind === JsonKind.object;
		const end = document.next(index);
		if (isObject && places) {
			for (let i = index + 1; i < end; i = document.next(i + 1)) {
				const name = document.string(i);
				const place = places.get(name);
				if (place !== undefined && !insert(place, i + 1, `element "${name}"`)) return false;
			}
		} else {
			const step = isObject ? 1 : 0;
			let place = 0;
			for (let i = index + 1; i < end && place < nested.length; i = document.next(i + step), place++) {
				if (!insert(place, i + step, `${place} element`)) return false;
			}
		}
		// Elements that were missing get their default, and of those that came twice the first counts.
		for (const element of elements) {
			cutTo(element, hasValid ? size + 1 : size);
			if (hasValid && element.size === size) element.appendDefault();
		}
		if (hasValid) (output as TupleBuilder).commit();
		return hasValid;
	});
}

function mapInserter(insertKey: JsonInserter, insertValue: JsonInserter): JsonInserter {
	return orNull(undefined, (output, document, index, options, settings, problem) => {
		if (document.kind(index) !== JsonKind.object) return cannotRead("Map", document, index, settings, problem);
		const { nested } = output as MapBuilder;
		const entries = nested.data as TupleBuilder;
		const [keys, values] = entries.elements as [ColumnBuilder, ColumnBuilder];
		const { size } = entries;
		for (let i = index + 1, end = document.next(index); i < end; i = document.next(i + 1)) {
			insertKey(keys, document, i, options, settings, problem);
			if (!insertValue(values, document, i + 1, options, settings, problem)) {
				if (!options.defaultForInvalid) {
					cutTo(keys, size);
					cutTo(values, size);
					entries.size = size;
					problem.text += ` (during reading value of key "${document.string(i)}")`;
					return false;
				}
				values.appendDefault();
			}
			entries.commit();
		}
		nested.commit();
		return true;
	});
}

function nullableInserter(insert: JsonInserter): JsonInserter {
	return (output, document, index, options, settings, problem) => {
		if (document.kind(index) === JsonKind.null) output.appendDefault();
		else {
			const { nested } = output as NullableBuilder;
			if (!insert(nested, document, index, options, settings, problem)) return false;
			(output as NullableBuilder).commit(false);
		}
		return true;
	};
}

function lowCardinalityInserter(type: LowCardinalityType, insert: JsonInserter): JsonInserter {
	const canBeNull = isNullable(type.nested);
	return (output, document, index, options, settings, problem) => {
		if (document.kind(index) === JsonKind.null && (canBeNull || settings.nullAsDefault)) {
			output.appendDefault();
			return true;
		}
		return (output as LowCardinalityBuilder).appendRead((builder) => insert(builder, document, index, options, settings, problem));
	};
}

function variantInserter(type: VariantType, nested: readonly JsonInserter[]): JsonInserter {
	const order = textOrder(type.variants);
	return (output, document, index, options, settings, problem) => {
		if (document.kind(index) === JsonKind.null) {
			output.appendDefault();
			return true;
		}
		const builder = output as VariantBuilder;
		for (const i of order) {
			if (!nested[i]!(builder.variant(i), document, index, options, settings, problem)) continue;
			builder.commit(i);
			return true;
		}
		return cannotRead("Map", document, index, settings, problem);
	};
}

/** Finds the type for a value of a dynamic column. Objects have a type that is known already. */
function typeOfValue(document: JsonDocument, index: number, settings: FormatSettings, objects: DataType, info: JsonInference): DataType {
	switch (document.kind(index)) {
		case JsonKind.null:
			return new Nullable(types.nothing);
		case JsonKind.true:
		case JsonKind.false:
			return types.bool;
		case JsonKind.int: {
			const type = Object.create(types.int64) as DataType; // told apart from the types of other values
			if (document.number(index) < 0) info.negative.add(type);
			return type;
		}
		case JsonKind.uint:
			return types.uint64;
		case JsonKind.double:
			return types.float64;
		case JsonKind.string: {
			const text = document.bytes(index);
			const time = inferTime(text, settings);
			if (time) return time;
			const number = settings.json.inferNumbersFromStrings ? inferNumberFromText(text, settings, true, info) : undefined;
			if (!number) return types.string;
			info.fromStrings.add(number);
			return number;
		}
		case JsonKind.array: {
			const elements = document.elements(index).map((element) => typeOfValue(document, element, settings, objects, info));
			if (elements.length === 0) return new ArrayType(types.nothing);
			if (typesAreEqual(elements)) return new ArrayType(elements.at(-1)!);
			if (!elements.every(isCompleteType)) return new TupleType(elements);
			const unified = [...elements];
			unifyTypes(unified, settings, true, info);
			return typesAreEqual(unified) ? new ArrayType(unified.at(-1)!) : new TupleType(elements);
		}
		default:
			return objects;
	}
}

/** The types of a dynamic column in the order in which they are tried. */
interface KnownTypes {
	readonly count: number;
	readonly inserters: readonly { readonly index: number; readonly insert: JsonInserter }[];
}

function dynamicInserter(objects: DataType, lookup: Lookup): JsonInserter {
	const inserters = new Map<string, JsonInserter>();
	const inserterOf = (name: string): JsonInserter => {
		let insert = inserters.get(name);
		if (!insert) {
			insert = jsonInserter(typeNamed(name), "Dynamic inference", lookup);
			inserters.set(name, insert);
		}
		return insert;
	};
	const knownTypes = new WeakMap<VariantBuilder, KnownTypes>();
	const typesOf = (builder: VariantBuilder): KnownTypes => {
		let known = knownTypes.get(builder);
		if (known?.count !== builder.ownCount) {
			const own = builder.ownTypes();
			const order = textOrder(own.map(([name]) => typeNamed(name)));
			known = { count: own.length, inserters: order.map((i) => ({ index: own[i]![1], insert: inserterOf(own[i]![0]) })) };
			knownTypes.set(builder, known);
		}
		return known;
	};

	return (output, document, index, options, settings, problem) => {
		if (document.kind(index) === JsonKind.null) {
			output.appendDefault();
			return true;
		}
		const builder = output as VariantBuilder;
		const exact = { ...options, convert: false };
		for (const { index: place, insert } of typesOf(builder).inserters) {
			if (!insert(builder.variant(place), document, index, exact, settings, problem)) continue;
			builder.commit(place);
			return true;
		}
		const info = new JsonInference();
		let type = finishJsonType(typeOfValue(document, index, settings, objects, info), settings, info);
		if (settings.schemaInferenceMakeColumnsNullable !== 0 && ["array", "tuple", "map"].includes(type.id)) {
			type = nullableEverywhere(type, settings);
		}
		type = removeNullable(type);
		if (!isCompleteType(type)) {
			throw new DbError(
				"INCORRECT_DATA",
				`Cannot infer the type of JSON element ${jsonValueText(document, index, settings)}, because it contains only nulls. To use String type for elements with incomplete type, enable setting input_format_json_infer_incomplete_types_as_strings`,
			);
		}
		const place = builder.indexOf(type.name);
		if (!inserterOf(type.name)(builder.variant(place), document, index, options, settings, problem)) return false;
		builder.commit(place);
		return true;
	};
}

/** What is known about the members of an object at one path. */
interface PathNode {
	readonly path: ByteString;
	readonly isSkipped: boolean;
	readonly insert: JsonInserter | undefined;
	readonly members: Map<ByteString, PathNode>;
}

/** Objects with more or longer names than this do not have them all kept. */
const maxKnownMembers = 10_000;
const longestKnownMember = 1000;

const duplicate = (path: ByteString): string =>
	`Duplicate path found during parsing JSON object: ${path}. You can enable setting type_json_skip_duplicated_paths to skip duplicated paths during insert`;

/** True if one of the sorted prefixes comes right before the path, which is how Proton looks for them. */
export function startsWithSkipped(path: ByteString, skipped: readonly ByteString[], alsoLast: boolean): boolean {
	const next = skipped.findIndex((other) => other >= path);
	if (skipped[next] === path) return true;
	if (next < 0 && !alsoLast) return false;
	const before = skipped[next < 0 ? skipped.length - 1 : next - 1];
	return before !== undefined && path.startsWith(before);
}

function objectInserter(type: JsonType, source: string, lookup: Lookup): JsonInserter {
	const typed = new Map(Array.from(type.typedPaths, ([path, inner]) => [path, jsonInserter(inner, source, lookup)]));
	const insertDynamic = dynamicInserter(type.nestedObjects, lookup);
	const single = emptyDynamic(32);
	const nodeOf = (path: ByteString): PathNode => ({
		path,
		isSkipped: startsWithSkipped(path, type.skipPaths, true) || type.matchesSkipPattern(path),
		insert: typed.get(path),
		members: new Map(),
	});
	const root = nodeOf("");

	const insertAt = (
		node: PathNode,
		output: ObjectBuilder,
		document: JsonDocument,
		index: number,
		options: JsonInsertOptions,
		settings: FormatSettings,
		problem: JsonProblem,
		shared: [ByteString, Uint8Array][],
	): boolean => {
		if (node.isSkipped) return true;
		const kind = document.kind(index);
		if (kind === JsonKind.object && !node.insert) {
			for (let i = index + 1, end = document.next(index); i < end; i = document.next(i + 1)) {
				const name = document.string(i);
				const canKeep = name.length <= longestKnownMember;
				let member = canKeep ? node.members.get(name) : undefined;
				if (!member) {
					member = nodeOf(node === root ? name : `${node.path}.${name}`);
					if (node.members.size >= maxKnownMembers) node.members.clear();
					if (canKeep) node.members.set(name, member);
				}
				if (!insertAt(member, output, document, i + 1, options, settings, problem, shared)) return false;
			}
			return true;
		}

		const { path } = node;
		if (kind === JsonKind.null && !node.insert && !output.hasDynamicPath(path)) return true;
		const builder = node.insert ? output.typedPath(path) : output.dynamicPath(path);
		if (builder && builder.size > output.size) return settings.json.skipDuplicatedPaths || fail(problem, duplicate(path));
		const insert = node.insert ?? insertDynamic;
		const target = builder ?? single.builder(1);
		if (!insert(target, document, index, options, settings, problem)) {
			problem.text += ` (while reading path ${path})`;
			return false;
		}
		if (!builder) {
			const value = new ByteWriter(64);
			writeDynamicValue((target as VariantBuilder).finish(), 0, value, sharedDataSettings(), lookup);
			shared.push([path, value.copy()]);
		}
		return true;
	};

	return orNull(undefined, (output, document, index, options, settings, problem) => {
		if (document.kind(index) !== JsonKind.object) {
			return fail(problem, `Cannot read JSON object from JSON element: ${jsonValueText(document, index, settings)}`);
		}
		const builder = output as ObjectBuilder;
		const shared: [ByteString, Uint8Array][] = [];
		let isDone = false;
		try {
			if (!insertAt(root, builder, document, index, options, settings, problem, shared)) return false;
			if (shared.length > 1) shared.sort((a, b) => comparePaths(a[0], b[0]) || compareValues(a[1], b[1]));
			for (const [i, [path, value]] of shared.entries()) {
				if (i === 0 || path !== shared[i - 1]![0]) builder.appendShared(path, value);
				else if (!settings.json.skipDuplicatedPaths) return fail(problem, duplicate(path));
			}
			builder.endRow();
			isDone = true;
			return true;
		} finally {
			if (!isDone) builder.dropRow();
		}
	});
}

/** Of several values of the same path the first one in this order stays. */
function compareValues(a: Uint8Array, b: Uint8Array): number {
	const length = Math.min(a.length, b.length);
	for (let i = 0; i < length; i++) if (a[i] !== b[i]) return a[i]! - b[i]!;
	return a.length - b.length;
}

/** The way to put JSON values into columns of a type. `source` names who asks if there is none. */
export function jsonInserter(type: DataType, source: string, lookup: Lookup): JsonInserter {
	const inner = (nested: DataType): JsonInserter => jsonInserter(nested, source, lookup);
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
		case "bool":
			return integerInserter(type as DataType & { kind: VectorKind | WideKind }, lookup(type.id === "bool" ? types.uint8 : type));
		case "float32":
		case "float64":
			return floatInserter(type);
		case "string":
			return insertString;
		case "fixed_string":
			return fixedStringInserter(type as FixedStringType);
		case "uuid":
			return textInserter("UUID", lookup(type));
		case "ipv4":
			return textInserter("IPv4", lookup(type));
		case "ipv6":
			return textInserter("IPv6", lookup(type));
		case "date":
		case "date32":
			return textInserter("Date", lookup(type));
		case "datetime":
			return textInserter("DateTime", lookup(type), insertTimeNumber);
		case "datetime64":
			return ticksInserter(type as DateTime64Type, lookup(type));
		case "decimal32":
		case "decimal64":
		case "decimal128":
		case "decimal256":
			return decimalInserter(type as DecimalType);
		case "enum8":
		case "enum16":
			return enumInserter(type as EnumType);
		case "low_cardinality":
			return lowCardinalityInserter(type as LowCardinalityType, inner((type as LowCardinalityType).nested));
		case "nullable":
			return nullableInserter(inner((type as NullableType).nested));
		case "array":
			return arrayInserter(inner((type as ArrayType).nested));
		case "tuple": {
			const { elements, names, hasNames } = type as TupleType;
			return tupleInserter(elements.map(inner), hasNames ? names : undefined);
		}
		case "map": {
			const { key, value } = type as MapType;
			if ((isLowCardinality(key) ? key.nested : key).id !== "string") {
				throw new DbError(
					"ILLEGAL_TYPE_OF_ARGUMENT",
					`${source} doesn't support the return type schema: ${type.name} with key type not String`,
				);
			}
			return mapInserter(inner(key), inner(value));
		}
		case "variant":
			return variantInserter(type as VariantType, (type as VariantType).variants.map(inner));
		case "dynamic":
			return dynamicInserter(new JsonType(), lookup);
		case "json":
			return objectInserter(type as JsonType, source, lookup);
		default:
			throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", `${source} doesn't support the return type schema: ${type.name}`);
	}
}
