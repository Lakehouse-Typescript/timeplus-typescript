/** Values out of texts with JSON, found by keys and positions. */
import type { ArrayBuilder, Column, ColumnBuilder, ColumnVector, StringBuilder, TupleBuilder, VectorBuilder } from "../../columns/index.ts";
import { ByteWriter } from "../../common/bytes.ts";
import { DbError } from "../../common/errors.ts";
import { type FormatSettings, serializationOf } from "../../serialization/index.ts";
import { JsonDocument, JsonKind } from "../../serialization/json-document.ts";
import { type JsonInserter, type JsonInsertOptions, jsonInserter, writeJsonValue } from "../../serialization/json-extract.ts";
import { ArrayType, type DataType, EnumType, isNullable, parseType, TupleType, types } from "../../types/index.ts";
import { dataOf, register } from "../core/define.ts";
import { type Argument, type ArgumentInfo, type FunctionDefinition, wrapNulls } from "../function.ts";
import { type Texts, textsOf } from "../text/texts.ts";
import { extractSettingsOf, hasNoValue, typeWithNulls, valuesOf, valueType, wrongCount } from "./base.ts";
import { Found, type FoundValue, JsonFinder, type Step } from "./find.ts";
import { sharedDocuments } from "./shared-documents.ts";

const nativeIntegers = new Set(["bool", "int8", "int16", "int32", "int64", "uint8", "uint16", "uint32", "uint64"]);

/** Positions of all rows as whole numbers of 32 bits. */
function positionsOf(column: Column): Int32Array {
	const { data } = dataOf(column) as ColumnVector;
	if (data.BYTES_PER_ELEMENT < 8) return Int32Array.from(data as Int32Array);
	const words = new Int32Array(data.buffer, data.byteOffset, data.length * 2);
	return Int32Array.from({ length: data.length }, (_, row) => words[row * 2]!);
}

/** The names and positions that lead to a value if they are the same in all rows and positions count from the front. */
function stepsOf(args: readonly Argument[]): Step[] | undefined {
	const steps: Step[] = [];
	for (const { type, column } of args) {
		if (!column.isConst) return undefined;
		if (type.id === "string") {
			const { chars, offsets } = textsOf(column);
			steps.push(chars.subarray(offsets[0], offsets[1]));
		} else {
			const position = positionsOf(column)[0]!;
			if (position <= 0) return undefined;
			steps.push(position - 1);
		}
	}
	return steps;
}

/** Goes from the whole text to the value that keys and positions lead to. */
class Path {
	readonly #steps: ({ texts: Texts } | { positions: Int32Array; step: 0 | 1 })[];
	/** The last key on the way. */
	keyBytes: Uint8Array = new Uint8Array(0);
	keyStart = 0;
	keyEnd = 0;

	constructor(args: readonly Argument[]) {
		this.#steps = args.map(({ type, column }) =>
			type.id === "string" ? { texts: textsOf(column) } : { positions: positionsOf(column), step: column.isConst ? 0 : 1 },
		);
	}

	/** The number of the value, or -1 if there is none. `root` is that of the whole text. */
	follow(document: JsonDocument, root: number, row: number): number {
		let at = root;
		this.keyStart = this.keyEnd = 0;
		for (const step of this.#steps) {
			const kind = document.kind(at);
			if ("texts" in step) {
				if (kind !== JsonKind.object) return -1;
				const { chars, offsets } = step.texts;
				const place = row * step.texts.step;
				this.keyBytes = chars;
				this.keyStart = offsets[place]!;
				this.keyEnd = offsets[place + 1]!;
				at = document.find(at, chars, this.keyStart, this.keyEnd);
				if (at < 0) return -1;
				continue;
			}
			if (kind < JsonKind.array) return -1;
			const size = document.size(at);
			const position = step.positions[row * step.step]!;
			const index = position >= 0 ? position - 1 : position + size;
			if (index < 0 || index >= size) return -1;
			if (kind === JsonKind.array) {
				at = document.element(at, index);
				this.keyStart = this.keyEnd = 0;
			} else {
				at = document.member(at, index);
				const name = document.bytes(at++);
				this.keyBytes = name.bytes;
				this.keyStart = name.start;
				this.keyEnd = name.end;
			}
		}
		return at;
	}
}

/** Appends one row for a value that was found, or gives false if it does not fit. */
type Insert = (output: ColumnBuilder, document: JsonDocument, at: number, path: Path, settings: FormatSettings) => boolean;

/** So many functions on the same texts cost less with a document for all of them than with a kernel for each. */
const SHARED_FROM = 4;

/** Appends one row for a value that a kernel has found, without the parser, or gives false if only that knows what to do. */
type QuickInsert = (output: ColumnBuilder, value: FoundValue, chars: Uint8Array) => boolean;

interface Extraction {
	readonly name: string;
	readonly aliases?: readonly string[];
	/** What the last argument is called in messages if it names a type. */
	readonly typeArgument?: string;
	type(name: string, args: readonly ArgumentInfo[]): DataType;
	insert(type: DataType, name: string): Insert;
	/** Appends values that need no parser. A function without it never uses the kernel. */
	quick?(type: DataType): QuickInsert;
	/** Only the kind of the value matters. */
	readonly isKind?: boolean;
}

function checkArguments(name: string, args: readonly ArgumentInfo[], steps: number): void {
	if (args.length === 0) throw wrongCount(name, "requires at least one argument");
	const first = valueType(args[0]!.type);
	if (first.id !== "string") {
		throw new DbError(
			"ILLEGAL_TYPE_OF_ARGUMENT",
			`The first argument of function ${name} should be a string containing JSON, illegal type: ${first.name}`,
		);
	}
	for (let i = 1; i <= steps; i++) {
		const type = valueType(args[i]!.type);
		if (type.id === "string" || nativeIntegers.has(type.id)) continue;
		throw new DbError(
			"ILLEGAL_TYPE_OF_ARGUMENT",
			`The argument ${i + 1} of function ${name} should be a string specifying key or an integer specifying index, illegal type: ${type.name}`,
		);
	}
}

function define({ name, typeArgument, type, insert, quick, isKind = false }: Extraction): FunctionDefinition {
	const countSteps = (args: readonly unknown[]): number => (name === "is_valid_json" ? 0 : args.length - (typeArgument ? 2 : 1));
	return {
		name,
		ownNulls: true,
		ownDynamic: true,
		ownLowCardinality: true,
		category: "JSON",
		returnType(args) {
			// Nulls inside of low_cardinality are refused by the check.
			const direct = args.filter((arg) => arg.type.id !== "low_cardinality");
			const result = typeWithNulls(direct, type(name, args));
			if (!hasNoValue(result)) checkArguments(name, args, countSteps(args));
			return result;
		},
		execute(args, resultType, rows, context) {
			if (hasNoValue(resultType)) return resultType.defaults(rows);
			const settings = extractSettingsOf(context);
			const { values, nulls } = valuesOf(args, rows);
			const jsonType = type(
				name,
				args.map((arg) => ({ ...arg, constant: arg.column.isConst ? arg.column : undefined })),
			);
			const append = insert(jsonType, name);
			const output = jsonType.createColumn().builder(rows);
			const pathArguments = values.slice(1, 1 + countSteps(values));
			const path = new Path(pathArguments);
			const texts = textsOf(values[0]!.column);
			const { chars, offsets, step } = texts;
			const tolerant = !settings.json.strictParser;
			const addRow = (document: JsonDocument, root: number, row: number): void => {
				const at = root < 0 ? -1 : path.follow(document, root, row);
				if (at < 0 || !append(output, document, at, path, settings)) output.appendDefault();
			};
			const steps = quick && step === 1 && !tolerant ? stepsOf(pathArguments) : undefined;
			// Without steps the parser would have to read all of the text again, unless only its kind matters.
			const finder = steps && (steps.length > 0 || isKind) ? JsonFinder.make(rows, steps) : undefined;
			let row = 0;
			const shared = step === 1 ? sharedDocuments.open(texts, rows, tolerant, finder ? SHARED_FROM : 2) : undefined;
			if (shared) {
				const { document, roots } = shared;
				try {
					for (; row < roots.length; row++) addRow(document, roots[row]!, row);
				} finally {
					sharedDocuments.close();
				}
			}
			const document = new JsonDocument();
			if (finder) {
				const quickly = quick!(jsonType);
				row = finder.forEach(texts, row, rows, (value, row) => {
					const { kind, start, end } = value;
					if (kind === Found.nothing) output.appendDefault();
					else if (kind === Found.unclear) addRow(document, document.parse(chars, offsets[row]!, offsets[row + 1]!) ? 0 : -1, row);
					else if (!quickly(output, value, chars)) {
						const isAdded = document.parse(chars, start, end) && append(output, document, 0, path, settings);
						if (!isAdded) output.appendDefault();
					}
				});
			}
			let isValid = false;
			for (; row < rows; row++) {
				if (step === 1 || row === 0) isValid = document.parse(chars, offsets[row]!, offsets[row + 1]!, tolerant);
				addRow(document, isValid ? 0 : -1, row);
			}
			const result = output.finish();
			return nulls ? wrapNulls(result, nulls, resultType) : result;
		},
	};
}

const strings = new ArrayType(types.string);
const pairsWith = (type: DataType): DataType => new ArrayType(new TupleType([types.string, type]));

const textOfValue = new ByteWriter(256);

function appendRaw(output: ColumnBuilder, document: JsonDocument, at: number, settings: FormatSettings): void {
	textOfValue.clear();
	writeJsonValue(document, at, textOfValue, settings);
	(output as StringBuilder).appendBytes(textOfValue.bytes, 0, textOfValue.length);
}

function appendText(output: ColumnBuilder, document: JsonDocument, at: number): void {
	const { bytes, start, end } = document.bytes(at);
	(output as StringBuilder).appendBytes(bytes, start, end);
}

function appendString(output: ColumnBuilder, document: JsonDocument, at: number, settings: FormatSettings): void {
	if (document.kind(at) === JsonKind.string) appendText(output, document, at);
	else appendRaw(output, document, at, settings);
}

/** Goes through the names in an object; each value stands behind its name. */
function eachMember(document: JsonDocument, at: number, visit: (name: number) => void): void {
	for (let i = at + 1, end = document.next(at); i < end; i = document.next(i + 1)) visit(i);
}

function eachElement(document: JsonDocument, at: number, visit: (element: number) => void): void {
	for (let i = at + 1, end = document.next(at); i < end; i = document.next(i)) visit(i);
}

const appendNumber = (output: ColumnBuilder, value: number): true => {
	(output as VectorBuilder).append(value);
	return true;
};

/** Values that are read by the parser, but without the rest of the text. */
const parsed = (): QuickInsert => () => false;

/** Whole numbers that are in the range of the type. */
function quickNumber({ id }: DataType): QuickInsert {
	return (output, { kind, low, high }) => {
		if (kind !== JsonKind.int || (high < 0 && id === "uint64")) return false;
		(output as VectorBuilder).appendWords(low, high);
		return true;
	};
}

const quickFloat: QuickInsert = (output, { kind, low, high }) =>
	kind === JsonKind.int && appendNumber(output, high * 4294967296 + (low >>> 0));

const quickText: QuickInsert = (output, { kind, start, end }, chars) => {
	if (kind !== JsonKind.string) return false;
	(output as StringBuilder).appendBytes(chars, start + 1, end - 1);
	return true;
};

function quickOf(type: DataType): QuickInsert {
	if (type.id === "int64" || type.id === "uint64") return quickNumber(type);
	if (type.id === "float64") return quickFloat;
	return type.id === "string" ? quickText : parsed();
}

const jsonTypes = new EnumType("enum8", [
	["Array", 91],
	["Object", 123],
	["String", 34],
	["Int64", 105],
	["UInt64", 117],
	["Double", 100],
	["Bool", 98],
	["Null", 0],
]);
/** The numbers of {@link jsonTypes} for each kind of value. */
const typeNumbers: Readonly<Record<JsonKind, number>> = { 0: 0, 1: 98, 2: 98, 3: 105, 4: 117, 5: 100, 6: 34, 7: 91, 8: 123 };

const allOrDefault: JsonInsertOptions = { boolsAsIntegers: true, defaultForInvalid: true, convert: true };

/** Inserts values by the rules of their type. */
function insertAs(inserter: JsonInserter, options: JsonInsertOptions): Insert {
	return (output, document, at, _path, settings) => inserter(output, document, at, options, settings, { text: "" });
}

const numbers = (type: DataType): Pick<Extraction, "type" | "insert" | "quick"> => ({
	type: () => type,
	insert: (_type, name) => insertAs(jsonInserter(type, name, serializationOf), { ...allOrDefault, boolsAsIntegers: false }),
	quick: quickOf,
});

/** The type that the last argument names. */
function namedType(name: string, args: readonly ArgumentInfo[], what: string): DataType {
	if (args.length < 2) throw wrongCount(name, "requires at least two arguments");
	const last = args.at(-1)!;
	const type = isNullable(last.type) ? last.type.nested : last.type;
	if (last.constant && type.id === "string") return parseType((last.constant.get(0) as string | null) ?? "");
	throw new DbError(
		"ILLEGAL_COLUMN",
		`The last argument of function ${name} should be a constant string specifying the ${what}, illegal value: ${last.name}`,
	);
}

const extractions: readonly Extraction[] = [
	{
		name: "json_has",
		type: () => types.bool,
		insert: () => (output) => appendNumber(output, 1),
		quick: () => (output) => appendNumber(output, 1),
		isKind: true,
	},
	{
		name: "is_valid_json",
		type(name, args) {
			if (args.length !== 1) throw wrongCount(name, "needs exactly one argument");
			return types.bool;
		},
		insert: () => (output) => appendNumber(output, 1),
		quick: () => (output) => appendNumber(output, 1),
		isKind: true,
	},
	{
		name: "json_length",
		type: () => types.uint64,
		insert: () => (output, document, at) => {
			if (document.kind(at) < JsonKind.array) return false;
			(output as VectorBuilder).appendInteger(document.size(at));
			return true;
		},
		quick: parsed,
	},
	{
		name: "json_key",
		type: () => types.string,
		insert:
			() =>
			(output, _document, _at, { keyBytes, keyStart, keyEnd }) => {
				if (keyStart === keyEnd) return false;
				(output as StringBuilder).appendBytes(keyBytes, keyStart, keyEnd);
				return true;
			},
	},
	{
		name: "json_type",
		type: () => jsonTypes,
		insert: () => (output, document, at) => appendNumber(output, typeNumbers[document.kind(at)]),
		// The kernel does not tell large whole numbers from others.
		quick:
			() =>
			(output, { kind }) =>
				kind !== JsonKind.double && appendNumber(output, typeNumbers[kind === Found.escaped ? JsonKind.string : (kind as JsonKind)]),
		isKind: true,
	},
	{ name: "json_extract_int", ...numbers(types.int64) },
	{ name: "json_extract_uint", ...numbers(types.uint64) },
	{ name: "json_extract_float", ...numbers(types.float64) },
	{
		name: "json_extract_bool",
		type: () => types.bool,
		insert: () => (output, document, at) => {
			const kind = document.kind(at);
			if (kind === JsonKind.true || kind === JsonKind.false) return appendNumber(output, kind === JsonKind.true ? 1 : 0);
			return (kind === JsonKind.int || kind === JsonKind.uint) && appendNumber(output, document.number(at) === 0 ? 0 : 1);
		},
		quick:
			() =>
			(output, { kind, low, high }) => {
				if (kind === JsonKind.int) return appendNumber(output, (low | high) === 0 ? 0 : 1);
				return (kind === JsonKind.true || kind === JsonKind.false) && appendNumber(output, kind === JsonKind.true ? 1 : 0);
			},
	},
	{
		name: "json_extract_string",
		type: () => types.string,
		insert: () => (output, document, at, _path, settings) => {
			if (document.kind(at) === JsonKind.null) return false;
			appendString(output, document, at, settings);
			return true;
		},
		quick: () => quickText,
	},
	{
		name: "json_extract_raw",
		type: () => types.string,
		insert: () => (output, document, at, _path, settings) => {
			appendRaw(output, document, at, settings);
			return true;
		},
		quick: parsed,
	},
	{
		name: "json_extract",
		typeArgument: "return data type",
		type: (name, args) => namedType(name, args, "return data type"),
		insert: (type, name) => insertAs(jsonInserter(type, name, serializationOf), allOrDefault),
		quick: quickOf,
	},
	{
		name: "json_extract_keys_and_values",
		typeArgument: "values' data type",
		type: (name, args) => pairsWith(namedType(name, args, "values' data type")),
		insert(type, name) {
			const pair = (type as ArrayType).nested as TupleType;
			const append = insertAs(jsonInserter(pair.elements[1]!, name, serializationOf), allOrDefault);
			return (output, document, at, path, settings) => {
				if (document.kind(at) !== JsonKind.object) return false;
				const pairs = (output as ArrayBuilder).data as TupleBuilder;
				const [keys, values] = pairs.elements as [ColumnBuilder, ColumnBuilder];
				const before = keys.size;
				eachMember(document, at, (member) => {
					if (append(values, document, member + 1, path, settings)) appendText(keys, document, member);
				});
				pairs.size = keys.size;
				if (keys.size === before) return false;
				(output as ArrayBuilder).commit();
				return true;
			};
		},
		quick: parsed,
	},
	{
		name: "json_extract_keys_and_values_raw",
		type: () => pairsWith(types.string),
		insert: () => (output, document, at, _path, settings) => {
			if (document.kind(at) !== JsonKind.object) return false;
			const pairs = (output as ArrayBuilder).data as TupleBuilder;
			const [keys, values] = pairs.elements as [ColumnBuilder, ColumnBuilder];
			eachMember(document, at, (member) => {
				appendText(keys, document, member);
				appendRaw(values, document, member + 1, settings);
			});
			pairs.size = keys.size;
			(output as ArrayBuilder).commit();
			return true;
		},
		quick: parsed,
	},
	{
		name: "json_extract_keys",
		type: () => strings,
		insert: () => (output, document, at) => {
			if (document.kind(at) !== JsonKind.object) return false;
			const { data } = output as ArrayBuilder;
			eachMember(document, at, (member) => appendText(data, document, member));
			(output as ArrayBuilder).commit();
			return true;
		},
		quick: parsed,
	},
	{ name: "json_extract_array", ...lists(appendString) },
	{ name: "json_extract_array_raw", ...lists(appendRaw) },
];

function lists(append: (output: ColumnBuilder, document: JsonDocument, at: number, settings: FormatSettings) => void) {
	const insert: Insert = (output, document, at, _path, settings) => {
		if (document.kind(at) !== JsonKind.array) return false;
		const { data } = output as ArrayBuilder;
		eachElement(document, at, (element) => append(data, document, element, settings));
		(output as ArrayBuilder).commit();
		return true;
	};
	return { type: () => strings, insert: () => insert, quick: parsed };
}

register(...extractions.map(define));
