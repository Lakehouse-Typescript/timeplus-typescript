/** Parts of texts: `substring`, `left` and `right`, by bytes and by characters. */
import { type ColumnString, StringBuilder } from "../../columns/index.ts";
import { DbError } from "../../common/errors.ts";
import { countCharacters, promisedLength } from "../../common/utf8.ts";
import { type DataType, isStringOrFixedString, types } from "../../types/index.ts";
import { register } from "../core/define.ts";
import { type Argument, type FunctionDefinition, illegalType } from "../function.ts";
import { isFixed, isNativeNumber, type Texts, textsOf, wholeNumbers, wrongCount } from "./texts.ts";

/** Finds parts of a text; the one that was found last is `from` and `to`. */
abstract class Slicer {
	from = 0;
	to = 0;

	abstract count(chars: Uint8Array, start: number, end: number): number;
	/** The part that begins `offset` characters after the start. */
	abstract fromLeft(chars: Uint8Array, start: number, end: number, offset: number, length: number): void;
	/** The part that begins `offset` characters before the end; `rest` characters come after it. */
	abstract fromRight(chars: Uint8Array, start: number, end: number, offset: number, length: number, rest: number): void;
}

class ByteSlicer extends Slicer {
	count(_chars: Uint8Array, start: number, end: number): number {
		return end - start;
	}

	fromLeft(_chars: Uint8Array, start: number, end: number, offset: number, length: number): void {
		this.from = Math.min(start + offset, end);
		this.to = Math.min(this.from + length, end);
	}

	fromRight(_chars: Uint8Array, start: number, end: number, offset: number, _length: number, rest: number): void {
		// What lies before the start counts for the length.
		this.from = Math.max(end - offset, start);
		this.to = Math.max(Math.min(end - rest, end), this.from);
	}
}

function skipForward(chars: Uint8Array, position: number, end: number, count: number): number {
	let at = position;
	for (let i = 0; i < count && at < end; i++) at += promisedLength(chars[at]!);
	return Math.min(at, end);
}

function skipBackward(chars: Uint8Array, start: number, position: number, count: number): number {
	let at = position;
	for (let i = 0; i < count && at > start; i++) {
		at--;
		while (at > start && (chars[at]! & 0xc0) === 0x80) at--;
	}
	return at;
}

class CharacterSlicer extends Slicer {
	count(chars: Uint8Array, start: number, end: number): number {
		return countCharacters(chars, start, end);
	}

	fromLeft(chars: Uint8Array, start: number, end: number, offset: number, length: number): void {
		this.from = skipForward(chars, start, end, offset);
		this.to = length === Infinity ? end : skipForward(chars, this.from, end, length);
	}

	fromRight(chars: Uint8Array, start: number, end: number, offset: number, length: number): void {
		this.from = skipBackward(chars, start, end, offset);
		this.to = length === Infinity ? end : skipForward(chars, this.from, end, length);
	}
}

/** Cuts a part out of each text; `cut` tells the slicer which. */
function slice(texts: Texts, rows: number, slicer: Slicer, cut: (start: number, end: number, row: number) => void): ColumnString {
	const { chars, offsets, step } = texts;
	const builder = new StringBuilder(rows, step === 0 ? 16 : offsets[rows]! - offsets[0]!);
	for (let row = 0; row < rows; row++) {
		slicer.from = 0;
		slicer.to = 0;
		cut(offsets[row * step]!, offsets[row * step + 1]!, row);
		builder.appendBytes(chars, slicer.from, slicer.to);
	}
	return builder.finish();
}

function checkText(definition: { name: string }, utf8: boolean, type: DataType): void {
	if (utf8 ? type.id !== "string" : !isStringOrFixedString(type)) illegalType(definition, type);
}

function executeSubstring(slicer: Slicer, args: readonly Argument[], rows: number): ColumnString {
	const texts = textsOf(args[0]!.column);
	const { chars } = texts;
	const starts = wholeNumbers(args[1]!.column, true);
	const lengths = args[2] && wholeNumbers(args[2].column, true);
	if (isFixed(args, 1) && starts.data[0] === 0 && (!lengths || isFixed(args, 2))) {
		throw new DbError("ZERO_ARRAY_OR_TUPLE_INDEX", "Indices in strings are 1-based");
	}
	return slice(texts, rows, slicer, (start, end, row) => {
		const offset = starts.data[row * starts.step]!;
		const given = lengths ? lengths.data[row * lengths.step]! : Infinity;
		let length = given;
		if (length < 0) length += offset > 0 ? slicer.count(chars, start, end) - (offset - 1) : -offset;
		if (offset === 0 || length <= 0) return;
		if (offset > 0) slicer.fromLeft(chars, start, end, offset - 1, length);
		// The sum of a very large offset and a small length is not exact, so the length itself says what is left out.
		else slicer.fromRight(chars, start, end, -offset, length, given < 0 ? -given : -offset - length);
	});
}

function substringFunction(name: string, slicer: Slicer, more: Partial<FunctionDefinition>): FunctionDefinition {
	const definition: FunctionDefinition = {
		name,
		dynamicResult: types.string,
		returnType(args) {
			if (args.length !== 2 && args.length !== 3) throw wrongCount(name, args.length, "2 or 3");
			checkText(definition, slicer instanceof CharacterSlicer, args[0]!.type);
			for (const { type } of args.slice(1)) if (!isNativeNumber(type)) illegalType(definition, type, "second argument");
			return types.string;
		},
		execute: (args, _resultType, rows) => executeSubstring(slicer, args, rows),
		...more,
	};
	return definition;
}

/** `left` and `right`: a part that begins at one end. A length below 0 leaves out that many characters at the other end. */
function endFunction(name: string, slicer: Slicer, isLeft: boolean): FunctionDefinition {
	const definition: FunctionDefinition = {
		name,
		arity: 2,
		dynamicResult: types.string,
		returnType([text, length]) {
			checkText(definition, slicer instanceof CharacterSlicer, text!.type);
			if (!isNativeNumber(length!.type)) illegalType(definition, length!.type, "second argument");
			return types.string;
		},
		execute(args, _resultType, rows) {
			const texts = textsOf(args[0]!.column);
			const { chars } = texts;
			const lengths = wholeNumbers(args[1]!.column, true);
			// With a constant below 0, `right` gives the whole text.
			const keepsAll = !isLeft && isFixed(args, 1);
			return slice(texts, rows, slicer, (start, end, row) => {
				let length = lengths.data[row * lengths.step]!;
				if (length < 0) length = keepsAll ? end - start : length + slicer.count(chars, start, end);
				if (length <= 0) return;
				if (isLeft) slicer.fromLeft(chars, start, end, 0, length);
				else slicer.fromRight(chars, start, end, length, length, 0);
			});
		},
	};
	return definition;
}

register(
	substringFunction("substring", new ByteSlicer(), { aliases: ["substr", "mid"] }),
	substringFunction("substring_utf8", new CharacterSlicer(), {}),
	endFunction("left", new ByteSlicer(), true),
	{ ...endFunction("left_utf8", new CharacterSlicer(), true), anyCase: false },
	endFunction("right", new ByteSlicer(), false),
	{ ...endFunction("right_utf8", new CharacterSlicer(), false), anyCase: false },
);
