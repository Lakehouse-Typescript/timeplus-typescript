/** What texts, arrays and maps are like: their length, whether they are empty, their first byte. */
import { type Column, ColumnArray, ColumnConst, ColumnFixedString, ColumnMap, ColumnObject, ColumnVector } from "../../columns/index.ts";
import { DbError } from "../../common/errors.ts";
import { countCharacters, findInvalidUtf8 } from "../../common/utf8.ts";
import { type DataType, isArray, isMap, isStringOrFixedString, types } from "../../types/index.ts";
import { valuesToText } from "../core/convert-text.ts";
import { dataOf, register } from "../core/define.ts";
import { type FunctionDefinition, illegalType } from "../function.ts";
import { textsOf, toUint64 } from "./texts.ts";

type Measure = (chars: Uint8Array, start: number, end: number) => number;

const others = new Set(["array", "map", "uuid", "ipv6", "ipv4"]);
const isMeasured = (type: DataType) => isStringOrFixedString(type) || others.has(type.id);

/** Offsets of the elements of each row. */
function elementOffsets(column: Column): Uint32Array {
	return column instanceof ColumnMap ? column.offsets : (column as ColumnArray).offsets;
}

const measures = {
	uint64: (values: Float64Array) => toUint64(values),
	int32: (values: Float64Array) => new ColumnVector("i32", Int32Array.from(values)),
	uint8: (values: Float64Array) => new ColumnVector("u8", Uint8Array.from(values)),
};

/** A function that gives a number for a text; `names` has the words of its message for types that it does not take after all. */
function measureFunction(
	name: string,
	result: keyof typeof measures,
	measure: Measure,
	names: { readonly [id: string]: string },
	{ arrays = false, aliases = [] }: { readonly arrays?: boolean; readonly aliases?: readonly string[] } = {},
): FunctionDefinition {
	const resultType = types[result];
	return {
		name,
		aliases,
		arity: 1,
		dynamicResult: resultType,
		returnType([arg]) {
			if (!isMeasured(arg!.type)) illegalType({ name }, arg!.type);
			return resultType;
		},
		execute([arg], _resultType, rows) {
			const { type } = arg!;
			const values = new Float64Array(rows);
			if (isStringOrFixedString(type)) {
				const { chars, offsets, step } = textsOf(arg!.column);
				for (let row = 0; row < rows; row++) values[row] = measure(chars, offsets[row * step]!, offsets[row * step + 1]!);
			} else if (arrays && (isArray(type) || isMap(type))) {
				const offsets = elementOffsets(dataOf(arg!.column));
				for (let row = 0; row < rows; row++) values[row] = offsets[row + 1]! - offsets[row]!;
			} else {
				const id = isMap(type) ? "array" : type.id;
				throw new DbError(
					"ILLEGAL_TYPE_OF_ARGUMENT",
					`Cannot apply function ${names[`${id} name`] ?? name} to ${names[id] ?? id} argument`,
				);
			}
			return measures[result](values);
		},
	};
}

const plainLength = measureFunction(
	"length",
	"uint64",
	(_chars, start, end) => end - start,
	{ ipv4: "IPv4", ipv6: "IPv6" },
	{ arrays: true },
);
/** The length of fixed strings is a constant. */
const length: FunctionDefinition = {
	...plainLength,
	execute(args, resultType, rows, context) {
		const data = dataOf(args[0]!.column);
		if (args[0]!.type.id === "fixed_string")
			return new ColumnConst(types.uint64.columnOf([BigInt((data as ColumnFixedString).width)]), rows);
		return plainLength.execute(args, resultType, rows, context);
	},
};

function isZero(chars: Uint8Array, start: number, end: number): boolean {
	for (let i = start; i < end; i++) if (chars[i] !== 0) return false;
	return true;
}

/** 1 for rows that have nothing in them. */
function findEmpty(column: Column, rows: number): Uint8Array {
	const result = new Uint8Array(rows);
	const data = dataOf(column);
	if (data instanceof ColumnFixedString) {
		const { chars, width } = data;
		for (let row = 0; row < rows; row++) result[row] = isZero(chars, row * width, (row + 1) * width) ? 1 : 0;
	} else if (data instanceof ColumnArray || data instanceof ColumnMap || data.kind === "string") {
		const offsets = data.kind === "string" ? (data as unknown as { offsets: Uint32Array }).offsets : elementOffsets(data);
		for (let row = 0; row < rows; row++) result[row] = offsets[row] === offsets[row + 1] ? 1 : 0;
	} else if (data instanceof ColumnObject && data.typedPaths.size > 0) return result;
	else for (let row = 0; row < rows; row++) result[row] = data.isDefaultAt(row) ? 1 : 0;
	return result;
}

function emptyFunction(name: string, whenEmpty: 0 | 1): FunctionDefinition {
	return {
		name,
		arity: 1,
		dynamicResult: whenEmpty === 1 ? types.bool : types.uint8,
		returnType([arg]) {
			if (!isMeasured(arg!.type) && !(whenEmpty === 1 && arg!.type.id === "json")) illegalType({ name }, arg!.type);
			return types.bool;
		},
		execute([arg], _resultType, rows) {
			const result = findEmpty(arg!.column, rows);
			if (whenEmpty === 0) for (let row = 0; row < rows; row++) result[row]! ^= 1;
			return new ColumnVector("u8", result);
		},
	};
}

const visibleWidth: FunctionDefinition = {
	name: "visible_width",
	arity: 1,
	ownNulls: true,
	returnType: () => types.uint64,
	execute([arg], _resultType, rows) {
		const column = arg!.column.full();
		const { chars, offsets } = arg!.type.id === "fixed_string" ? textsOf(column) : valuesToText(column, arg!.type, rows);
		const widths = new Uint32Array(rows);
		for (let row = 0; row < rows; row++) widths[row] = countCharacters(chars, offsets[row]!, offsets[row + 1]!);
		return toUint64(widths);
	},
};

register(
	length,
	emptyFunction("empty", 1),
	emptyFunction("not_empty", 0),
	measureFunction(
		"length_utf8",
		"uint64",
		countCharacters,
		{ "uuid name": "lengthUTF8" },
		{ aliases: ["char_length", "character_length"] },
	),
	measureFunction("ascii", "int32", (chars, start, end) => (start < end ? chars[start]! : 0), { ipv4: "IPv4", ipv6: "IPv6" }),
	measureFunction("is_valid_utf8", "uint8", (chars, start, end) => (findInvalidUtf8(chars, start, end) < 0 ? 1 : 0), {}),
	visibleWidth,
);
