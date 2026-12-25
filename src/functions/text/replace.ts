/** `replace_all`, `replace_one` and the same with regular expressions. */
import type { Column } from "../../columns/index.ts";
import { bytesToString, stringToBytes } from "../../common/bstr.ts";
import { DbError } from "../../common/errors.ts";
import { Regex, RegexError } from "../../common/regex/index.ts";
import { Finder } from "../../common/search.ts";
import { isStringOrFixedString, types } from "../../types/index.ts";
import { register } from "../core/define.ts";
import type { FunctionDefinition } from "../function.ts";
import { constantBytes, type Texts, TextWriter, textsOf } from "./texts.ts";

type Replace = (texts: Texts, rows: number, needle: Uint8Array, replacement: Uint8Array, once: boolean) => Column;

const replaceTexts: Replace = ({ chars, offsets }, rows, needle, replacement, once) => {
	const finder = new Finder(needle);
	const end = offsets[rows]!;
	const writer = new TextWriter(rows, end - offsets[0]!);
	let row = 0;
	let copied = offsets[0]!;
	const copyTo = (at: number) => {
		writer.add(chars, copied, at);
		copied = at;
	};
	for (let from = copied; from < end; ) {
		const at = finder.find(chars, from, end);
		if (at < 0) break;
		while (offsets[row + 1]! <= at) {
			copyTo(offsets[++row]!);
			writer.endRow();
		}
		from = offsets[row + 1]!;
		// What begins in one row and ends in the next is no match.
		if (at + needle.length > from) continue;
		copyTo(at);
		writer.add(replacement);
		copied = at + needle.length;
		if (!once) from = copied;
	}
	while (row < rows) {
		copyTo(offsets[++row]!);
		writer.endRow();
	}
	return writer.finish();
};

/** Splits a replacement into texts and the numbers of groups. */
function parseReplacement(replacement: Uint8Array, groups: number): (Uint8Array | number)[] {
	const parts: (Uint8Array | number)[] = [];
	let text: number[] = [];
	const endText = () => {
		if (text.length > 0) parts.push(Uint8Array.from(text));
		text = [];
	};
	for (let i = 0; i < replacement.length; i++) {
		if (replacement[i] !== 0x5c || i + 1 === replacement.length) {
			text.push(replacement[i]!);
			continue;
		}
		const digit = replacement[++i]! - 0x30;
		if (digit >= 0 && digit <= 9) {
			endText();
			parts.push(digit);
		} else text.push(replacement[i]!);
	}
	endText();
	const wrong = parts.find((part) => typeof part === "number" && part > groups);
	if (wrong !== undefined) {
		throw new DbError(
			"BAD_ARGUMENTS",
			`Id ${wrong} in replacement string is an invalid substitution, regexp has only ${groups} capturing groups`,
		);
	}
	return parts;
}

function parsePattern(pattern: Uint8Array): Regex {
	try {
		return new Regex(bytesToString(pattern));
	} catch (error) {
		if (!(error instanceof RegexError)) throw error;
		throw new DbError("BAD_ARGUMENTS", `The pattern argument is not a valid re2 pattern: ${error.message}`);
	}
}

type ReplaceMatches = (texts: Texts, rows: number, once: boolean) => Column;

function matchReplacer(needle: Uint8Array, replacement: Uint8Array): ReplaceMatches {
	const regex = parsePattern(needle);
	const parts = parseReplacement(replacement, Math.min(regex.groups, 9));
	const highest = parts.reduce<number>((most, part) => (typeof part === "number" ? Math.max(most, part) : most), 0);
	const slots = new Int32Array(2 * highest + 2);
	return ({ chars, offsets }, rows, once) => {
		const writer = new TextWriter(rows, offsets[rows]! - offsets[0]!);
		for (let row = 0; row < rows; row++) {
			const start = offsets[row]!;
			const end = offsets[row + 1]!;
			let copied = start;
			for (let from = start; from < end && regex.find(chars, start, end, from, slots); ) {
				writer.add(chars, copied, slots[0]!);
				copied = slots[1]!;
				for (const part of parts) {
					if (typeof part !== "number") writer.add(part);
					else if (slots[2 * part]! >= 0) writer.add(chars, slots[2 * part]!, slots[2 * part + 1]!);
				}
				if (once) break;
				from = slots[0] === copied ? copied + 1 : copied;
			}
			writer.add(chars, copied, end);
			writer.endRow();
		}
		return writer.finish();
	};
}

const replaceMatches: Replace = (texts, rows, needle, replacement, once) => matchReplacer(needle, replacement)(texts, rows, once);

/** `replace_regexp_all` for single texts. */
export function textReplacer(pattern: string, replacement: string): (text: string) => string {
	const replace = matchReplacer(stringToBytes(pattern), stringToBytes(replacement));
	return (text) => replace(textsOf(types.string.columnOf([text])), 1, false).get(0) as string;
}

function replaceFunction(name: string, replace: Replace, once: boolean, aliases: readonly string[] = []): FunctionDefinition {
	return {
		name,
		aliases,
		arity: 3,
		constantArguments: [1, 2],
		dynamicResult: types.string,
		returnType(args) {
			for (const [i, { type }] of args.entries()) {
				if (isStringOrFixedString(type)) continue;
				const place = ["first", "second", "third"][i];
				throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", `Illegal type ${type.name} of ${place} argument of function ${name}`);
			}
			return types.string;
		},
		execute([haystack, needle, replacement], _resultType, rows) {
			const pattern = constantBytes(needle!);
			if (pattern.length === 0) {
				throw new DbError("ARGUMENT_OUT_OF_BOUND", "Length of the second argument of function replace must be greater than 0.");
			}
			return replace(textsOf(haystack!.column), rows, pattern, constantBytes(replacement!), once);
		},
	};
}

register(
	replaceFunction("replace_all", replaceTexts, false, ["replace"]),
	replaceFunction("replace_one", replaceTexts, true),
	replaceFunction("replace_regexp_all", replaceMatches, false, ["replace_regexp", "replace_regex"]),
	replaceFunction("replace_regexp_one", replaceMatches, true),
);
