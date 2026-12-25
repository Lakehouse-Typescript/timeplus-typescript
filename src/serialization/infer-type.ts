import { bytesToString } from "../common/bstr.ts";
import { ByteReader } from "../common/bytes.ts";
import { tryParseDateTime64BestEffort, tryParseDateTimeBestEffort } from "../common/date-best-effort.ts";
import { tryReadDateText, tryReadDateTime64Text, tryReadDateTimeText } from "../common/date-text.ts";
import { DbError } from "../common/errors.ts";
import { TimeZone } from "../common/time-zone.ts";
import {
	ArrayType,
	canBeMapKey,
	type DataType,
	DateTime64Type,
	DateTimeType,
	getServerTimeZone,
	IntegerType,
	isArray,
	isMap,
	isNullable,
	isTuple,
	isVariant,
	MapType,
	makeNullable,
	makeNullableSafe,
	NullableType,
	parseType,
	removeNullable,
	TupleType,
	types,
	VariantType,
} from "../types/index.ts";
import type { EscapingRule, FormatSettings } from "./format-settings.ts";
import { fieldKind, JsonPathsType, type Kind, type Path } from "./json-paths.ts";
import { hadFraction, readFloat, readIntegerChecked } from "./read-number.ts";
import { isDigit, matchAnyCase, type PieceOfBytes, readJsonString, readQuoted, tryByte } from "./read-text.ts";

/** Finds types for text, as Proton does for formats that do not name any. */

/** What has to be known about the types that were found in JSON. Types are told apart by identity. */
export class JsonInference {
	/** Integers that are below zero. */
	readonly negative = new Set<DataType>();
	/** Numbers that stood in quotes. */
	readonly fromStrings = new Set<DataType>();
	readonly mergeNamedTuples: boolean;

	constructor(mergeNamedTuples = false) {
		this.mergeNamedTuples = mergeNamedTuples;
	}
}

const int64 = (): DataType => new IntegerType("int64");
const uint64 = (): DataType => new IntegerType("uint64");

export function typesAreEqual(list: readonly DataType[]): boolean {
	return list.every((type) => list[0]!.equals(type));
}

const isNothing = (type: DataType): boolean => type.id === "nothing";
const isNothingOrNull = (type: DataType): boolean => isNothing(removeNullable(type));

// Making types of several values the same

/** Changes the types of a list; `kinds` is always what the list has. */
type Change = (list: DataType[], kinds: Set<Kind>) => void;

function replace(list: DataType[], change: (type: DataType) => DataType): void {
	list.forEach((type, i) => {
		list[i] = change(type);
	});
}

function countKinds(list: readonly DataType[], kinds: Set<Kind>): void {
	kinds.clear();
	for (const type of list) kinds.add(fieldKind(type));
}

/** Goes down to the simple types, and up again through those that hold others. */
function changeRecursively(list: DataType[], changeSimple: Change, changeComplex: Change): void {
	const kinds = new Set<Kind>();
	countKinds(list, kinds);
	const inner = (parts: DataType[]): DataType[] => {
		changeRecursively(parts, changeSimple, changeComplex);
		return parts;
	};
	if (kinds.has("array")) {
		if (kinds.size === 1) {
			const nested = inner(list.map((type) => (type as ArrayType).nested));
			replace(list, () => new ArrayType(nested.shift()!));
		}
	} else if (kinds.has("tuple")) {
		if (kinds.size === 1) {
			const tuples = list as TupleType[];
			const width = tuples[0]!.elements.length;
			if (tuples.every((type) => type.elements.length === width)) {
				const columns = tuples[0]!.elements.map((_, i) => inner(tuples.map((type) => type.elements[i]!)));
				list.forEach((_, row) => {
					list[row] = new TupleType(columns.map((column) => column[row]!));
				});
			}
		}
	} else if (kinds.has("map")) {
		if (kinds.size === 1) {
			const keys = inner(list.map((type) => (type as MapType).key));
			const values = inner(list.map((type) => (type as MapType).value));
			replace(list, () => new MapType(keys.shift()!, values.shift()!));
		}
	} else if (kinds.has("nullable")) {
		const nested = inner(list.map(removeNullable));
		replace(list, (type) => (isNullable(type) ? makeNullable(nested.shift()!) : nested.shift()!));
	} else {
		changeSimple(list, kinds);
		return;
	}
	changeComplex(list, kinds);
}

function fillNothing(list: DataType[], kinds: Set<Kind>): void {
	if (!kinds.has("nothing") || kinds.size <= 1) return;
	const known = list.findLast((type) => !isNothing(type))!;
	replace(list, (type) => (isNothing(type) ? known : type));
	kinds.delete("nothing");
}

/** Integers become unsigned if one of them needs that and none is negative. */
function joinIntegers(list: DataType[], kinds: Set<Kind>, info: JsonInference | undefined): void {
	if (!kinds.has("int64") || !kinds.has("uint64")) return;
	let hasNegative = false;
	replace(list, (type) => {
		if (type.id !== "int64") return type;
		if (!info?.negative.has(type)) return uint64();
		hasNegative = true;
		return type;
	});
	if (!hasNegative) kinds.delete("int64");
}

function joinIntegersAndFloats(list: DataType[], kinds: Set<Kind>, info: JsonInference | undefined): void {
	if (!kinds.has("float64") || !(kinds.has("int64") || kinds.has("uint64"))) return;
	replace(list, (type) => {
		if (type.id !== "int64" && type.id !== "uint64") return type;
		const float = info?.fromStrings.has(type) ? newFloat() : types.float64;
		if (info?.fromStrings.delete(type)) info.fromStrings.add(float);
		return float;
	});
	kinds.delete("int64");
	kinds.delete("uint64");
}

const isInferredTime = (type: DataType): boolean => type.id === "date" || type.id === "datetime" || type.id === "datetime64";

function joinTimes(list: DataType[], kinds: Set<Kind>): void {
	const hasTimes = kinds.has("datetime");
	const hasTicks = kinds.has("datetime64");
	const count = Number(kinds.has("date")) + Number(hasTimes) + Number(hasTicks);
	if (count === 0) return;
	if (kinds.size !== count) {
		replace(list, (type) => (isInferredTime(type) ? types.string : type));
		for (const kind of ["date", "datetime", "datetime64"] as const) kinds.delete(kind);
		kinds.add("string");
		return;
	}
	if (hasTicks) {
		replace(list, (type) => (type.id === "datetime64" ? type : new DateTime64Type(9)));
		kinds.delete("date");
		kinds.delete("datetime");
	} else if (hasTimes) {
		replace(list, (type) => (type.id === "datetime" ? type : new DateTimeType()));
		kinds.delete("date");
	}
}

function joinToVariant(list: DataType[], kinds: Set<Kind>): void {
	if (typesAreEqual(list)) return;
	const variant = new VariantType(list.flatMap((type) => (isVariant(type) ? type.variants : [type])));
	replace(list, () => variant);
	kinds.clear();
	kinds.add("variant");
}

/** Numbers that were found in strings are strings again if other strings are none. */
function joinNumbersAndStrings(list: DataType[], kinds: Set<Kind>, settings: FormatSettings, info: JsonInference | undefined): void {
	if (!kinds.has("string") || !(kinds.has("int64") || kinds.has("uint64") || kinds.has("float64"))) return;
	const all = settings.json.readNumbersAsStrings || !info;
	replace(list, (type) => (type.isNumber && (all || info.fromStrings.has(type)) ? types.string : type));
	countKinds(list, kinds);
}

function joinBoolsAndNumbers(list: DataType[], kinds: Set<Kind>): void {
	const number = kinds.has("int64") ? int64 : kinds.has("uint64") ? uint64 : kinds.has("float64") ? () => types.float64 : undefined;
	if (!kinds.has("uint8") || !number) return;
	replace(list, (type) => (type.id === "bool" ? number() : type));
	kinds.delete("uint8");
}

function joinBoolsAndStrings(list: DataType[], kinds: Set<Kind>): void {
	if (!kinds.has("string") || !kinds.has("uint8")) return;
	replace(list, (type) => (type.id === "bool" ? types.string : type));
	kinds.delete("uint8");
}

function joinJsonPaths(list: DataType[], kinds: Set<Kind>, settings: FormatSettings, info: JsonInference | undefined): void {
	if (!kinds.has("json_paths")) return;
	const merged = new JsonPathsType();
	for (const type of list) {
		if (type instanceof JsonPathsType) merged.merge(type, (pair) => unifyTypes(pair, settings, true, info));
	}
	replace(list, (type) => (type instanceof JsonPathsType ? merged : type));
}

function joinNullable(list: DataType[], kinds: Set<Kind>): void {
	if (!kinds.has("nullable")) return;
	replace(list, makeNullableSafe);
	countKinds(list, kinds);
}

function fillNothingOrNull(list: DataType[], kinds: Set<Kind>): void {
	const known = list.findLast((type) => !isNothingOrNull(type));
	if (!known || !list.some(isNothingOrNull)) return;
	replace(list, (type) => (isNothingOrNull(type) ? known : type));
	countKinds(list, kinds);
}

/** Tuples whose elements all have one type become arrays. */
function tuplesToArrays(list: DataType[], kinds: Set<Kind>): void {
	if (!kinds.has("tuple")) return;
	let none = true;
	for (const [i, type] of list.entries()) {
		if (!isTuple(type)) continue;
		if (type.hasNames) return;
		if (typesAreEqual(type.elements)) list[i] = new ArrayType(type.elements.at(-1)!);
		else none = false;
	}
	if (none) kinds.delete("tuple");
}

/** Tuples of different sizes, or together with arrays, become arrays if their elements can have one type. */
function joinTuplesAndArrays(list: DataType[], kinds: Set<Kind>, settings: FormatSettings, info: JsonInference | undefined): void {
	if (!kinds.has("tuple")) return;
	const tuples = list.filter(isTuple);
	if (tuples.some((type) => type.hasNames)) return;
	if (!kinds.has("array") && tuples.every((type) => type.elements.length === tuples[0]!.elements.length)) return;
	const nested = list.flatMap((type) => (isArray(type) ? [type.nested] : isTuple(type) ? type.elements : []));
	unifyTypes(nested, settings, true, info);
	if (!typesAreEqual(nested)) return;
	replace(list, (type) => (isArray(type) || isTuple(type) ? new ArrayType(nested.at(-1)!) : type));
	kinds.delete("tuple");
}

function joinMapsAndStrings(list: DataType[], kinds: Set<Kind>): void {
	if (!kinds.has("map") || !kinds.has("string")) return;
	replace(list, (type) => (isMap(type) ? types.string : type));
	kinds.delete("map");
}

/** Named tuples become one with the elements of all of them. */
function joinNamedTuples(list: DataType[], kinds: Set<Kind>, settings: FormatSettings, info: JsonInference): void {
	if (!kinds.has("tuple")) return;
	const byName = new Map<string, DataType[]>();
	const isNamed = (type: DataType): type is TupleType => isTuple(type) && type.hasNames;
	for (const type of list) {
		if (!isNamed(type)) continue;
		type.names.forEach((name, i) => {
			const known = byName.get(name);
			if (known) known.push(type.elements[i]!);
			else byName.set(name, [type.elements[i]!]);
		});
	}
	const elements: DataType[] = [];
	for (const parts of byName.values()) {
		unifyTypes(parts, settings, true, info);
		if (!typesAreEqual(parts)) return;
		elements.push(parts[0]!);
	}
	const merged = new TupleType(elements, [...byName.keys()]);
	replace(list, (type) => (isNamed(type) ? merged : type));
}

/** Tries to make the types of a list equal, in place. If that does not work, they are still different afterwards. */
export function unifyTypes(list: DataType[], settings: FormatSettings, isJson: boolean, info?: JsonInference): void {
	const { json, tryInferVariant } = settings;
	const changeSimple: Change = (simple, kinds) => {
		fillNothing(simple, kinds);
		if (settings.tryInferIntegers) {
			joinIntegers(simple, kinds, info);
			joinIntegersAndFloats(simple, kinds, info);
		}
		if (settings.tryInferDates || settings.tryInferDatetimes) joinTimes(simple, kinds);
		if (isJson) {
			if (json.inferNumbersFromStrings || json.readNumbersAsStrings) joinNumbersAndStrings(simple, kinds, settings, info);
			if (json.readBoolsAsNumbers) joinBoolsAndNumbers(simple, kinds);
			if (json.readBoolsAsStrings) joinBoolsAndStrings(simple, kinds);
			if (json.inferObjectsAsTuples) joinJsonPaths(simple, kinds, settings, info);
		}
		if (tryInferVariant) joinToVariant(simple, kinds);
	};
	const changeComplex: Change = (complex, kinds) => {
		joinNullable(complex, kinds);
		fillNothingOrNull(complex, kinds);
		if (isJson) {
			tuplesToArrays(complex, kinds);
			joinTuplesAndArrays(complex, kinds, settings, info);
			if (json.readObjectsAsStrings) joinMapsAndStrings(complex, kinds);
			if (info?.mergeNamedTuples) joinNamedTuples(complex, kinds, settings, info);
		}
		if (tryInferVariant) joinToVariant(complex, kinds);
	};
	changeRecursively(list, changeSimple, changeComplex);
}

// Times and numbers

const allDigits = (bytes: Uint8Array): boolean => bytes.every(isDigit);

/** The type of a text that is a date or a time. */
export function inferTime(field: PieceOfBytes, settings: FormatSettings): DataType | undefined {
	const bytes = field.bytes.subarray(field.start, field.end);
	const { length } = bytes;
	const read = (parse: (input: ByteReader) => unknown): boolean => {
		const input = new ByteReader(bytes);
		return parse(input) !== undefined && input.atEnd;
	};
	if (settings.tryInferDates && length >= 8 && length <= 10 && !allDigits(bytes)) {
		if (read((input) => tryReadDateText(input, "-/:"))) return types.date;
	}
	if (!settings.tryInferDatetimes || length === 0 || length > 50 || !bytes.some(isDigit) || allDigits(bytes)) return undefined;
	if (read((input) => readFloat(input, false, false))) return undefined;
	const zone = TimeZone.get(getServerTimeZone());
	const isAmerican = settings.dateTimeInput === "best_effort_us";
	if (settings.dateTimeInput === "basic") {
		if (read((input) => tryReadDateTimeText(input, zone, "-/:", ":"))) return new DateTimeType();
		if (read((input) => tryReadDateTime64Text(input, 9, zone, "-/:", ":"))) return new DateTime64Type(9);
	} else {
		if (read((input) => tryParseDateTimeBestEffort(input, zone, isAmerican))) return new DateTimeType();
		if (read((input) => tryParseDateTime64BestEffort(input, 9, zone, isAmerican))) return new DateTime64Type(9);
	}
	return undefined;
}

function readInteger(input: ByteReader, start: number, info: JsonInference | undefined): DataType | undefined {
	input.position = start;
	const signed = readIntegerChecked(input, 64, true);
	if (signed !== undefined) {
		const type = int64();
		if (signed < 0) info?.negative.add(type);
		return type;
	}
	input.position = start;
	return readIntegerChecked(input, 64, false) === undefined ? undefined : uint64();
}

function newFloat(): DataType {
	return Object.create(types.float64) as DataType;
}

function inferNumber(input: ByteReader, settings: FormatSettings, isJson: boolean, info?: JsonInference): DataType | undefined {
	if (input.atEnd) return undefined;
	const start = input.position;
	const isFloat = readFloat(input, false, false, isJson || settings.tryInferExponentFloats) !== undefined;
	if (!settings.tryInferIntegers) return isFloat ? types.float64 : undefined;
	return isFloat && hadFraction ? types.float64 : readInteger(input, start, info);
}

/** The type of a text that is a number and nothing else. */
export function inferNumberFromText(
	field: PieceOfBytes,
	settings: FormatSettings,
	isJson = false,
	info?: JsonInference,
): DataType | undefined {
	const input = new ByteReader(field.bytes, field.start, field.end);
	if (settings.tryInferIntegers) {
		const integer = readInteger(input, field.start, info);
		if (integer && input.atEnd) return integer;
	}
	input.position = field.start;
	const isFloat = readFloat(input, false, false, isJson || settings.tryInferExponentFloats) !== undefined;
	return isFloat && input.atEnd ? newFloat() : undefined;
}

// Values

/** Finds the type of a value at the place where the input stands, and moves behind it. */
class ValueInference {
	readonly #input: ByteReader;
	readonly #settings: FormatSettings;
	readonly #isJson: boolean;
	readonly #info: JsonInference | undefined;

	constructor(input: ByteReader, settings: FormatSettings, info: JsonInference | undefined) {
		this.#input = input;
		this.#settings = settings;
		this.#isJson = info !== undefined;
		this.#info = info;
	}

	#checkDepth(depth: number): void {
		const { maxParserDepth } = this.#settings;
		if (depth <= maxParserDepth) return;
		throw new DbError("TOO_DEEP_RECURSION", `Maximum parse depth (${maxParserDepth}) exceeded. Consider raising max_parser_depth setting.`);
	}

	value(depth = 1): DataType | undefined {
		this.#checkDepth(depth);
		const input = this.#input;
		input.skipWhitespace();
		if (input.atEnd) return undefined;
		switch (input.peek()) {
			case 91:
				return this.#array(depth);
			case 40:
				if (!this.#isJson) return this.#tuple(depth);
				break;
			case 123:
				return this.#isJson && this.#settings.json.inferObjectsAsTuples ? this.#paths(depth) : this.#map(depth);
			case 34:
				if (this.#isJson) return this.#string(false);
				break;
			case 39:
				if (!this.#isJson) return this.#string(false);
				break;
		}
		if (this.#word("true") || this.#word("false")) return types.bool;
		if (this.#word("null")) {
			return this.#settings.schemaInferenceMakeColumnsNullable === 0 ? types.nothing : new NullableType(types.nothing);
		}
		if (this.#word("nan")) return types.float64;
		if ((input.peek() | 32) === 110) input.position++;
		return inferNumber(input, this.#settings, this.#isJson, this.#info);
	}

	#word(text: string): boolean {
		const start = this.#input.position;
		if (matchAnyCase(this.#input, text)) return true;
		this.#input.position = start;
		return false;
	}

	/** Reads what stands between brackets with commas. `read` gives false to stop. */
	#list(close: number, read: () => boolean): boolean {
		const input = this.#input;
		input.position++;
		input.skipWhitespace();
		for (let i = 0; !input.atEnd && input.peek() !== close; i++) {
			if (i > 0) {
				if (!tryByte(input, 44)) return false;
				input.skipWhitespace();
			}
			if (!read()) return false;
			input.skipWhitespace();
		}
		if (input.atEnd) return false;
		input.position++;
		input.skipWhitespace();
		return true;
	}

	/** The types of the elements between brackets, or undefined if one has none. */
	#elements(close: number, depth: number): DataType[] | undefined {
		const found: (DataType | undefined)[] = [];
		if (!this.#list(close, () => found.push(this.value(depth)) > 0)) return undefined;
		return found.includes(undefined) ? undefined : (found as DataType[]);
	}

	#array(depth: number): DataType | undefined {
		const nested = this.#elements(93, depth + 2);
		if (!nested) return undefined;
		if (nested.length === 0) return new ArrayType(types.nothing);
		if (typesAreEqual(nested)) return new ArrayType(nested.at(-1)!);
		// The elements of JSON arrays can get another type in the light of other rows.
		if (this.#isJson && !nested.every(isCompleteType)) return new TupleType(nested);
		const unified = [...nested];
		unifyTypes(unified, this.#settings, this.#isJson, this.#info);
		if (typesAreEqual(unified)) return new ArrayType(unified.at(-1)!);
		return this.#isJson ? new TupleType(nested) : undefined;
	}

	#tuple(depth: number): DataType | undefined {
		const nested = this.#elements(41, depth + 1);
		return nested && nested.length > 0 ? new TupleType(nested) : undefined;
	}

	#string(isKey: boolean): DataType | undefined {
		const input = this.#input;
		const field = this.#isJson ? readJsonString(input, this.#settings.json, false) : readQuoted(input, false);
		if (!field) return undefined;
		const type = isKey ? types.string : this.#textType(field);
		input.skipWhitespace();
		return type;
	}

	#textType(field: PieceOfBytes): DataType {
		const time = inferTime(field, this.#settings);
		if (time) return time;
		if (this.#info && this.#settings.json.inferNumbersFromStrings) {
			const number = inferNumberFromText(field, this.#settings, true, this.#info);
			if (number) {
				this.#info.fromStrings.add(number);
				return number;
			}
		}
		return types.string;
	}

	#paths(depth: number): DataType | undefined {
		const paths = new JsonPathsType();
		return this.#object(paths, [], depth) ? paths : undefined;
	}

	#object(paths: JsonPathsType, path: Path, depth: number): boolean {
		this.#checkDepth(depth);
		const input = this.#input;
		let isEmpty = true;
		const isDone = this.#list(125, () => {
			isEmpty = false;
			const key = readJsonString(input, this.#settings.json, false);
			if (!key) return false;
			const inner = [...path, bytesToString(key.bytes, key.start, key.end)];
			input.skipWhitespace();
			if (!tryByte(input, 58)) return false;
			input.skipWhitespace();
			if (input.peek() === 123) return this.#object(paths, inner, depth + 1);
			const type = this.value(depth + 1);
			if (type) paths.set(inner, type);
			return type !== undefined;
		});
		if (isDone && isEmpty && path.length > 0) paths.set(path, types.nothing);
		return isDone;
	}

	#map(depth: number): DataType | undefined {
		const input = this.#input;
		const keys: (DataType | undefined)[] = [];
		const values: (DataType | undefined)[] = [];
		const isDone = this.#list(125, () => {
			keys.push(this.#isJson ? this.#string(true) : this.value(depth + 1));
			input.skipWhitespace();
			if (!tryByte(input, 58)) return false;
			input.skipWhitespace();
			values.push(this.value(depth + 1));
			return true;
		});
		if (!isDone || keys.includes(undefined) || values.includes(undefined)) return undefined;
		if (keys.length === 0) return new MapType(types.nothing, types.nothing);
		if (this.#isJson && this.#settings.json.readObjectsAsStrings) return types.string;
		const unify = (list: DataType[]): boolean => {
			if (this.#isJson || !typesAreEqual(list)) unifyTypes(list, this.#settings, this.#isJson, this.#info);
			return typesAreEqual(list);
		};
		if (!this.#isJson && !unify(keys as DataType[])) return undefined;
		if (!unify(values as DataType[])) return undefined;
		const key = removeNullable(keys.at(-1)!);
		return canBeMapKey(key) ? new MapType(key, values.at(-1)!) : undefined;
	}
}

/** The type of the value at the start of the input, as `VALUES` has them. */
export function inferQuoted(input: ByteReader, settings: FormatSettings): DataType | undefined {
	return new ValueInference(input, settings, undefined).value();
}

/** The type of the JSON value at the start of the input. */
export function inferJson(input: ByteReader, settings: FormatSettings, info: JsonInference): DataType | undefined {
	return new ValueInference(input, settings, info).value();
}

function wholeQuoted(field: Uint8Array, settings: FormatSettings): DataType | undefined {
	const input = new ByteReader(field);
	const type = inferQuoted(input, settings);
	return input.atEnd ? type : undefined;
}

const wholeOf = (bytes: Uint8Array): PieceOfBytes => ({ bytes, start: 0, end: bytes.length });

/** The type of a field of a text format, or undefined if it says nothing. */
export function inferField(field: Uint8Array, settings: FormatSettings, rule: EscapingRule, info?: JsonInference): DataType | undefined {
	const { csv, tsv } = settings;
	if (rule === "Quoted") return wholeQuoted(field, settings);
	if (rule === "JSON") {
		const input = new ByteReader(field);
		const type = inferJson(input, settings, info ?? new JsonInference());
		return input.atEnd ? type : undefined;
	}
	const isCsv = rule === "CSV";
	if (!isCsv && rule !== "Escaped" && rule !== "Raw") {
		throw new DbError("BAD_ARGUMENTS", `Cannot determine the type for value with ${rule} escaping rule`);
	}
	if (!(isCsv ? csv : tsv).bestEffortInference) return types.string;
	if (field.length === 0) return undefined;
	const text = field.length <= 1000 ? bytesToString(field) : "";
	if (text === (isCsv ? csv : tsv).nullText) return new NullableType(types.nothing);
	// Proton asks for the type with this name, which it does not have.
	if (text === settings.boolFalse || text === settings.boolTrue) return parseType("Bool");
	if (!isCsv) {
		const time = inferTime(wholeOf(field), settings);
		if (time) return time;
		if (field[0] === 48 && field.length > 1) return types.string;
		return wholeQuoted(field, settings) ?? types.string;
	}
	const first = field[0]!;
	if (field.length > 1 && (first === 39 || first === 34) && field.at(-1) === first) {
		const inner = field.subarray(1, -1);
		const time = inferTime(wholeOf(inner), settings);
		if (time) return time;
		const type = wholeQuoted(inner, settings);
		const isText =
			!type || (csv.inferStringsFromQuotedTuples && isTuple(type)) || (!csv.inferNumbersFromStrings && type.isNumber) || type.id === "bool";
		return isText ? types.string : type;
	}
	const whole = wholeOf(field);
	return inferNumberFromText(whole, settings) ?? inferTime(whole, settings) ?? types.string;
}

/** Tries to make two types equal that were found for one column. */
export function unifyFieldTypes(pair: DataType[], settings: FormatSettings, rule: EscapingRule, info?: JsonInference): void {
	if (rule === "None" || rule === "XML") {
		throw new DbError("BAD_ARGUMENTS", `Cannot transform inferred types for value with ${rule} escaping rule`);
	}
	unifyTypes(pair, settings, rule === "JSON", rule === "JSON" ? info : undefined);
}

// What becomes of the types in the end

/** Gives up on what is still open in a type that was found in JSON: tuples that can be arrays, objects, and values that were never there. */
export function finishJsonType(type: DataType, settings: FormatSettings, info: JsonInference | undefined, keepNothing = false): DataType {
	const { json } = settings;
	const finish = (inner: DataType, keep = keepNothing): DataType => finishJsonType(inner, settings, info, keep);
	if (!keepNothing && isNothing(type) && json.inferIncompleteAsStrings) return types.string;
	if (isNullable(type)) return new NullableType(finish(type.nested));
	if (type instanceof JsonPathsType) {
		if (type.isEmpty && json.inferIncompleteAsStrings) return types.string;
		return finish(type.finish(json.stringForAmbiguousPaths));
	}
	if (isArray(type)) return new ArrayType(finish(type.nested));
	if (isMap(type)) {
		const key = isNothing(type.key) && json.inferIncompleteAsStrings ? types.string : type.key;
		return new MapType(key, finish(type.value));
	}
	if (isVariant(type)) return new VariantType(type.variants.map((variant) => finish(variant)));
	if (!isTuple(type)) return type;
	if (type.hasNames)
		return new TupleType(
			type.elements.map((element) => finish(element)),
			type.names,
		);

	const asArray = (elements: readonly DataType[]): DataType | undefined => {
		const unified = [...elements];
		unifyTypes(unified, settings, true, info);
		return typesAreEqual(unified) ? new ArrayType(unified.at(-1)!) : undefined;
	};
	const array = asArray(type.elements);
	if (array) return finish(array, false);
	const elements = type.elements.map((element) => finish(element, true));
	return asArray(elements) ?? new TupleType(keepNothing ? elements : elements.map((element) => finish(element, false)));
}

/** False if some part of the type is not known, since there were only nulls or empty arrays. */
export function isCompleteType(type: DataType): boolean {
	if (isNothing(type)) return false;
	if (isNullable(type) || isArray(type)) return isCompleteType(type.nested);
	if (isTuple(type)) return type.elements.every(isCompleteType);
	if (isMap(type)) return isCompleteType(type.key) && isCompleteType(type.value);
	return true;
}

/** The type with every part nullable that can be. */
export function nullableEverywhere(type: DataType, settings: FormatSettings): DataType {
	const change = (inner: DataType): DataType => nullableEverywhere(inner, settings);
	if (isArray(type)) return new ArrayType(change(type.nested));
	if (isVariant(type)) {
		return new VariantType(
			type.variants.map((variant) => (isArray(variant) || isTuple(variant) || isMap(variant) ? change(variant) : variant)),
		);
	}
	if (isTuple(type)) return new TupleType(type.elements.map(change), type.hasNames ? type.names : undefined);
	if (isMap(type)) return new MapType(removeNullable(change(type.key)), change(type.value));
	if (type.id === "json" && !settings.schemaInferenceMakeJsonColumnsNullable) return type;
	return makeNullableSafe(type);
}
