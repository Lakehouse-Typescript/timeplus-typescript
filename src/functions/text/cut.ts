/** Functions that keep a part of each text by its content, or repair it: `trim_left`, `to_string_cut_to_zero`, `to_valid_utf8`. */
import { ColumnString, StringBuilder } from "../../columns/index.ts";
import { DbError } from "../../common/errors.ts";
import { promisedLength, utf8Length } from "../../common/utf8.ts";
import { isStringOrFixedString, types } from "../../types/index.ts";
import { register } from "../core/define.ts";
import { type FunctionDefinition, illegalType } from "../function.ts";
import { copyBytes, type Texts, textsOf, textToText } from "./texts.ts";

const SPACE = 32;

function trim({ chars, offsets }: Texts, rows: number, left: boolean, right: boolean): ColumnString {
	const ends = new Uint32Array(rows + 1);
	const target = new Uint8Array(offsets[rows]! - offsets[0]!);
	let at = 0;
	for (let row = 0; row < rows; row++) {
		let start = offsets[row]!;
		let end = offsets[row + 1]!;
		if (left) while (start < end && chars[start] === SPACE) start++;
		if (right) while (start < end && chars[end - 1] === SPACE) end--;
		copyBytes(chars, start, end, target, at);
		at += end - start;
		ends[row + 1] = at;
	}
	return new ColumnString(ends, target.subarray(0, at));
}

const trimFunction = (name: string, left: boolean, right: boolean) =>
	textToText(name, (column) => trim(textsOf(column), column.size, left, right), {
		onFixedString() {
			throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", "Functions trim_feft, trim_right and trim_both cannot work with fixed_string argument");
		},
	});

const cutToZero: FunctionDefinition = {
	name: "to_string_cut_to_zero",
	arity: 1,
	dynamicResult: types.string,
	returnType([arg]) {
		if (!isStringOrFixedString(arg!.type)) illegalType(cutToZero, arg!.type);
		return types.string;
	},
	execute([arg], _resultType, rows) {
		const { chars, offsets, step } = textsOf(arg!.column);
		const builder = new StringBuilder(rows);
		for (let row = 0; row < rows; row++) {
			const start = offsets[row * step]!;
			const end = offsets[row * step + 1]!;
			let zero = start;
			while (zero < end && chars[zero] !== 0) zero++;
			builder.appendBytes(chars, start, zero);
		}
		return builder.finish();
	},
};

/** Copies a text with U+FFFD in place of bytes that are not UTF-8; one for each group of them. */
function repair(chars: Uint8Array, start: number, end: number, target: Uint8Array, at: number): number {
	let to = at;
	let isReplaced = false;
	const replace = () => {
		if (!isReplaced) {
			target[to++] = 0xef;
			target[to++] = 0xbf;
			target[to++] = 0xbd;
		}
		isReplaced = true;
	};
	for (let i = start; i < end; ) {
		const length = chars[i]! < 0x80 ? 1 : utf8Length(chars, i, end);
		if (length > 0) {
			for (let k = 0; k < length; k++) target[to++] = chars[i++]!;
			isReplaced = false;
			continue;
		}
		replace();
		// A character that the end cuts off takes all of the rest with it.
		if (promisedLength(chars[i]!) > end - i) break;
		i++;
	}
	return to;
}

const toValidUtf8 = textToText(
	"to_valid_utf8",
	(column) => {
		const { chars, offsets } = textsOf(column);
		const { size } = column;
		const builder = new StringBuilder(size, offsets[size]! - offsets[0]!);
		for (let row = 0; row < size; row++) {
			const start = offsets[row]!;
			const end = offsets[row + 1]!;
			const at = builder.reserve(3 * (end - start));
			builder.commit(repair(chars, start, end, builder.chars, at));
		}
		return builder.finish();
	},
	{
		onFixedString() {
			throw new DbError("ILLEGAL_COLUMN", "Column of type fixed_string is not supported by to_valid_utf8 function");
		},
	},
);

register(
	trimFunction("trim_left", true, false),
	trimFunction("trim_right", false, true),
	trimFunction("trim_both", true, true),
	cutToZero,
	toValidUtf8,
);
