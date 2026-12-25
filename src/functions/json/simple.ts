/** Quick functions that look for `"name":` in a text without reading the JSON. */
import { type Column, StringBuilder, type VectorBuilder } from "../../columns/index.ts";
import { stringToBytes } from "../../common/bstr.ts";
import { ByteReader } from "../../common/bytes.ts";
import { Finder } from "../../common/search.ts";
import { sharedDataSettings } from "../../serialization/dynamic.ts";
import { appendWhole } from "../../serialization/number.ts";
import { readFloat, readIntegerChecked } from "../../serialization/read-number.ts";
import { readJsonString } from "../../serialization/read-text.ts";
import { type DataType, types } from "../../types/index.ts";
import { register } from "../core/define.ts";
import { constantValue, type FunctionDefinition, illegalType } from "../function.ts";
import { refuseFixedString, searchFunction, searchRows } from "../text/string-search.ts";
import { type Texts, textsOf } from "../text/texts.ts";

const names = (suffix: string) => ({ name: `simple_json_${suffix}`, aliases: [`visit_param_${suffix}`] });

/** Calls `found` for each row that has the name, with the place behind the colon. */
function eachRow(texts: Texts, name: string, rows: number, found: (row: number, at: number) => void): void {
	const needle = stringToBytes(`"${name}":`);
	searchRows(new Finder(needle), needle.length, texts, rows, (row, at) => found(row, at + needle.length));
}

type AppendNumber = (output: VectorBuilder, input: ByteReader) => void;

function numberFunction(suffix: string, type: DataType, append: AppendNumber): FunctionDefinition {
	const { name, aliases } = names(suffix);
	return searchFunction(name, {
		aliases,
		category: "JSON",
		starts: false,
		constantArguments: [1],
		dynamicResult: type,
		execute([haystack, needle], _resultType, rows) {
			if (haystack!.type.id === "fixed_string") refuseFixedString(name);
			const texts = textsOf(haystack!.column.full());
			const output = type.createColumn().builder(rows) as VectorBuilder;
			const input = new ByteReader(texts.chars);
			const addZeros = (count: number): void => {
				while (output.size < count) output.appendDefault();
			};
			eachRow(texts, constantValue(needle) as string, rows, (row, at) => {
				addZeros(row);
				input.position = at;
				input.end = texts.offsets[row + 1]!;
				append(output, input);
			});
			addZeros(rows);
			return output.finish();
		},
	});
}

const integer =
	(signed: boolean): AppendNumber =>
	(output, input) => {
		if (input.peek() === 34) input.position++;
		appendWhole(output, readIntegerChecked(input, 64, signed) ?? 0, output.kind);
	};

const word = [116, 114, 117, 101];
const isTrue = ({ bytes, position, end }: ByteReader): boolean =>
	position + 4 <= end && word.every((byte, i) => bytes[position + i] === byte);

/** Appends what is found between `start` and `end`. */
type AppendText = (output: StringBuilder, chars: Uint8Array, start: number, end: number) => void;

function textFunction(suffix: string, append: AppendText): FunctionDefinition {
	const { name, aliases } = names(suffix);
	const definition: FunctionDefinition = {
		name,
		aliases,
		category: "JSON",
		arity: 2,
		constantArguments: [1],
		dynamicResult: types.string,
		returnType(args) {
			for (const { type } of args) if (type.id !== "string") illegalType(definition, type);
			return types.string;
		},
		execute([haystack, needle], _resultType, rows): Column {
			const texts = textsOf(haystack!.column.full());
			const output = new StringBuilder(rows, texts.chars.length / 5);
			const addEmpty = (count: number): void => {
				while (output.size < count) output.appendDefault();
			};
			eachRow(texts, constantValue(needle) as string, rows, (row, at) => {
				addEmpty(row);
				append(output, texts.chars, at, texts.offsets[row + 1]!);
			});
			addEmpty(rows);
			return output.finish();
		},
	};
	return definition;
}

/** Ends of what can stand open. */
const closing: Readonly<Record<number, number>> = { 34: 34, 91: 93, 123: 125 };

/** Copies a value as it is, up to the comma or bracket behind it. */
const appendRaw: AppendText = (output, chars, start, end) => {
	const open: number[] = [];
	let expected = 0;
	for (let at = start; at < end; at++) {
		const byte = chars[at]!;
		if (expected !== 0 && byte === expected) {
			open.pop();
			expected = open.at(-1) ?? 0;
		} else if (expected === 34) {
			if (byte === 92 && chars[at + 1] === 34 && at + 1 < end) at++;
		} else if (closing[byte] !== undefined) {
			expected = closing[byte];
			open.push(expected);
		} else if (expected === 0 && (byte === 44 || byte === 125)) {
			output.appendBytes(chars, start, at);
			return;
		}
	}
};

register(
	numberFunction("has", types.bool, (output) => output.append(1)),
	numberFunction("extract_bool", types.bool, (output, input) => output.append(isTrue(input) ? 1 : 0)),
	numberFunction("extract_int", types.int64, integer(true)),
	numberFunction("extract_uint", types.uint64, integer(false)),
	numberFunction("extract_float", types.float64, (output, input) => {
		if (input.peek() === 34) input.position++;
		output.append(readFloat(input, false, false) ?? 0);
	}),
	textFunction("extract_raw", appendRaw),
	textFunction("extract_string", (output, chars, start, end) => {
		const found = readJsonString(new ByteReader(chars, start, end), sharedDataSettings().json, false);
		if (found) output.appendBytes(found.bytes, found.start, found.end);
	}),
);
