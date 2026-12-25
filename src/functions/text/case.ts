/** Texts that keep their length: other case, turned around, letters exchanged. */
import { ColumnFixedString, type ColumnString, StringBuilder } from "../../columns/index.ts";
import { DbError } from "../../common/errors.ts";
import { toLowerCode, toUpperCode } from "../../common/unicode-case.ts";
import { countCharacters, promisedLength, readUtf8, utf8Length, writeUtf8 } from "../../common/utf8.ts";
import { isArray, isStringOrFixedString, types } from "../../types/index.ts";
import { dataOf, getFunction, register } from "../core/define.ts";
import { columnTypeName } from "../core/structure.ts";
import { type FunctionDefinition, illegalType } from "../function.ts";
import { changeTexts, constantBytes, copyBytes, textToText } from "./texts.ts";

/** Changes the case of the 26 letters from `first` on. */
function flipLetters(chars: Uint8Array, start: number, end: number, target: Uint8Array, at: number, first: number): void {
	const distance = at - start;
	for (let i = start; i < end; i++) {
		const byte = chars[i]!;
		target[i + distance] = (byte - first) >>> 0 < 26 ? byte ^ 0x20 : byte;
	}
}

const caseFunction = (name: string, alias: string, first: string) =>
	textToText(
		name,
		(column) =>
			changeTexts(column, (chars, start, end, target, at) => flipLetters(chars, start, end, target, at, first.charCodeAt(0)), true),
		{ aliases: [alias] },
	);

/** Letters keep their case if the other one takes more or less bytes. What stands behind C2 or E2 is never changed, broken or not. */
function changeCase(
	chars: Uint8Array,
	start: number,
	end: number,
	target: Uint8Array,
	first: number,
	toCase: (code: number) => number,
): void {
	const base = start;
	let i = start;
	while (i < end) {
		const byte = chars[i]!;
		const at = i - base;
		if (byte < 0x80) {
			target[at] = (byte - first) >>> 0 < 26 ? byte ^ 0x20 : byte;
			i++;
			continue;
		}
		const length = promisedLength(byte);
		if ((byte === 0xc2 || byte === 0xe2) && i + length <= end) {
			for (let k = 0; k < length; k++) target[at + k] = chars[i + k]!;
			i += length;
			continue;
		}
		const code = readUtf8(chars, i, end);
		if (code >= 0) {
			const other = toCase(code);
			const otherLength = other < 0x80 ? 1 : other < 0x800 ? 2 : other < 0x10000 ? 3 : 4;
			if (otherLength === length) writeUtf8(target, at, other);
			else for (let k = 0; k < length; k++) target[at + k] = chars[i + k]!;
			i += length;
			continue;
		}
		target[at] = byte;
		i++;
	}
}

const utf8CaseFunction = (name: string, first: string, toCase: (code: number) => number) =>
	textToText(
		name,
		(column) =>
			changeTexts(column, (chars, start, end, target, at) =>
				changeCase(chars, start, end, target.subarray(at), first.charCodeAt(0), toCase),
			),
		{
			onFixedString() {
				throw new DbError("BAD_ARGUMENTS", "Functions lower_utf8 and upper_utf8 cannot work with fixed_string argument");
			},
		},
	);

const reverse: FunctionDefinition = {
	name: "reverse",
	arity: 1,
	injective: true,
	returnType([arg]) {
		return arg!.type;
	},
	execute(args, resultType, rows, context) {
		const { type } = args[0]!;
		if (!isStringOrFixedString(type) && !isArray(type)) {
			throw new DbError("ILLEGAL_COLUMN", `Illegal column ${columnTypeName(type)} of argument of function reverse`);
		}
		if (isArray(type)) return getFunction("array_reverse").execute(args, resultType, rows, context);
		return changeTexts(args[0]!.column, (chars, start, end, target, at) => {
			for (let i = end - 1; i >= start; i--) target[at++] = chars[i]!;
		});
	},
};

/** Characters in the opposite order. A character of four bytes counts as four of one byte, as it does in Proton. */
function reverseCharacters(chars: Uint8Array, start: number, end: number, target: Uint8Array, at: number): void {
	let to = at + end - start;
	for (let i = start; i < end; ) {
		const byte = chars[i]!;
		const length = byte < 0xbf ? 1 : byte < 0xe0 ? 2 : byte < 0xf0 ? 3 : 1;
		to -= length;
		for (let k = 0; k < length; k++) {
			// What is missing at the end of a broken text is a zero byte.
			if (to + k >= at) target[to + k] = i + k < end ? chars[i + k]! : 0;
		}
		i += length;
	}
}

const reverseUtf8 = textToText("reverse_utf8", (column) => changeTexts(column, reverseCharacters), {
	injective: true,
	onFixedString() {
		throw new DbError("ILLEGAL_COLUMN", "Cannot apply function reverse_utf8 to fixed string");
	},
});

const positions = ["first", "second", "third"];

function translateFunction(
	name: string,
	execute: (column: ColumnString | ColumnFixedString, from: Uint8Array, to: Uint8Array) => ColumnString,
) {
	const definition: FunctionDefinition = {
		name,
		arity: 3,
		constantArguments: [1, 2],
		returnType(args) {
			for (const [i, { type }] of args.entries())
				if (!isStringOrFixedString(type)) illegalType(definition, type, `${positions[i]} argument`);
			return types.string;
		},
		execute([text, from, to]) {
			return execute(dataOf(text!.column) as ColumnString, constantBytes(from!), constantBytes(to!));
		},
	};
	return definition;
}

const sameLength = () => new DbError("BAD_ARGUMENTS", "Second and third arguments must be the same length");

const translate = translateFunction("translate", (column, from, to) => {
	if (from.length !== to.length) throw sameLength();
	const map = Uint8Array.from({ length: 256 }, (_, byte) => byte);
	for (let i = 0; i < from.length; i++) {
		if (from[i]! > 127 || to[i]! > 127) throw new DbError("BAD_ARGUMENTS", "Second and third arguments must be ASCII strings");
		map[from[i]!] = to[i]!;
	}
	const change = (chars: Uint8Array, start: number, end: number, target: Uint8Array, at: number) => {
		for (let i = start; i < end; i++) target[at++] = map[chars[i]!]!;
	};
	if (column instanceof ColumnFixedString) {
		throw new DbError("LOGICAL_ERROR", "Unexpected return type from translate. Expected String. Got FixedString");
	}
	return changeTexts(column, change, true) as ColumnString;
});

function characterMap(from: Uint8Array, to: Uint8Array): Map<number, number> {
	if (countCharacters(from, 0, from.length) !== countCharacters(to, 0, to.length)) throw sameLength();
	const map = new Map<number, number>();
	for (let i = 0, k = 0; i < from.length && k < to.length; ) {
		const source = readUtf8(from, i, from.length);
		const target = readUtf8(to, k, to.length);
		if (source < 0) throw new DbError("BAD_ARGUMENTS", "Second argument must be a valid UTF-8 string");
		if (target < 0) throw new DbError("BAD_ARGUMENTS", "Third argument must be a valid UTF-8 string");
		map.set(source, target);
		i += promisedLength(from[i]!);
		k += promisedLength(to[k]!);
	}
	return map;
}

const translateUtf8 = translateFunction("translate_utf8", (column, from, to) => {
	if (column instanceof ColumnFixedString) {
		throw new DbError("BAD_ARGUMENTS", "Function translateUTF8 does not support fixed_string argument");
	}
	const map = characterMap(from, to);
	const ascii = Int32Array.from({ length: 128 }, (_, code) => map.get(code) ?? -1);
	const { chars, offsets, size } = column;
	const builder = new StringBuilder(size, offsets[size]! - offsets[0]!);
	for (let row = 0; row < size; row++) {
		const end = offsets[row + 1]!;
		// A character can grow from one byte to four.
		let at = builder.reserve(4 * (end - offsets[row]!));
		const target = builder.chars;
		for (let i = offsets[row]!; i < end; ) {
			const byte = chars[i]!;
			if (byte < 0x80) {
				const other = ascii[byte]!;
				if (other < 0) target[at++] = byte;
				else at = writeUtf8(target, at, other);
				i++;
				continue;
			}
			const length = Math.min(promisedLength(byte), end - i);
			const other = utf8Length(chars, i, end) > 0 ? map.get(readUtf8(chars, i, end)) : undefined;
			if (other === undefined) {
				copyBytes(chars, i, i + length, target, at);
				at += length;
			} else at = writeUtf8(target, at, other);
			i += length;
		}
		builder.commit(at);
	}
	return builder.finish();
});

register(
	caseFunction("lower", "lcase", "A"),
	caseFunction("upper", "ucase", "a"),
	utf8CaseFunction("lower_utf8", "A", toLowerCode),
	utf8CaseFunction("upper_utf8", "a", toUpperCode),
	reverse,
	reverseUtf8,
	translate,
	translateUtf8,
);
