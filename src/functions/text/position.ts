/** Where texts are in others and how often: `position`, `count_substrings` and `has_token`, with their variants. */
import { ColumnVector } from "../../columns/index.ts";
import { DbError } from "../../common/errors.ts";
import { Finder, smallAscii } from "../../common/search.ts";
import { toLowerCode } from "../../common/unicode-case.ts";
import { promisedLength, readUtf8, writeUtf8 } from "../../common/utf8.ts";
import { types } from "../../types/index.ts";
import { register } from "../core/define.ts";
import type { FunctionDefinition } from "../function.ts";
import {
	advance,
	countLetters,
	numberSearchFunction,
	refuseFixedString,
	type Search,
	type SearchArguments,
	type Searcher,
	type SearchKind,
	searchFunction,
	searchKinds,
	searchRows,
} from "./string-search.ts";
import { constantBytes, type Texts, textsOf } from "./texts.ts";

const QUESTION_MARK = 63;

/** A text as small letters, with question marks for characters that are not UTF-8. */
function toSmall(chars: Uint8Array, start: number, end: number): Uint8Array {
	const result = new Uint8Array(4 * (end - start));
	let to = 0;
	for (let at = start; at < end; ) {
		const code = readUtf8(chars, at, end);
		to = writeUtf8(result, to, code < 0 ? QUESTION_MARK : toLowerCode(code));
		at += promisedLength(chars[at]!);
	}
	return result.subarray(0, to);
}

/** With two constants the search is done in small letters rather than without regard to case. */
function prepare(
	{ haystacks, needles, ...rest }: SearchArguments,
	kind: SearchKind,
): SearchArguments & { readonly make: SearchKind["searcher"] } {
	if (haystacks.step + needles.step > 0 || !kind.utf8 || !kind.suffix.startsWith("_case"))
		return { haystacks, needles, ...rest, make: kind.searcher };
	const small = ({ chars, offsets }: Texts): Texts => {
		const text = toSmall(chars, offsets[0]!, offsets[1]!);
		return { chars: text, offsets: Uint32Array.of(0, text.length), step: 0 };
	};
	return { haystacks: small(haystacks), needles: small(needles), ...rest, make: (needle) => new Finder(needle) };
}

/** Calls `each` for every row with the searcher for its needle. */
function eachNeedle(
	needles: Texts,
	rows: number,
	make: SearchKind["searcher"],
	each: (row: number, searcher: Searcher, length: number) => void,
): void {
	const { chars, offsets, step } = needles;
	let searcher: Searcher | undefined;
	for (let row = 0; row < rows; row++) {
		const start = offsets[row * step]!;
		const end = offsets[row * step + 1]!;
		if (!searcher || step === 1) searcher = make(chars.subarray(start, end));
		each(row, searcher, end - start);
	}
}

function findPositions(kind: SearchKind): Search {
	const { utf8 } = kind;
	return (args, result) => {
		const { haystacks, needles, starts, rows, make } = prepare(args, kind);
		const { chars, offsets, step } = haystacks;
		const length = needles.offsets[1]! - needles.offsets[0]!;
		if (step === 1 && needles.step === 0 && !starts && length > 0) {
			const searcher = make(needles.chars.subarray(needles.offsets[0], needles.offsets[1]));
			searchRows(searcher, length, haystacks, rows, (row, at) => {
				result[row] = 1 + countLetters(chars, offsets[row]!, at, utf8);
			});
			return;
		}
		eachNeedle(needles, rows, make, (row, searcher, needleLength) => {
			const start = offsets[row * step]!;
			const end = offsets[row * step + 1]!;
			const first = starts ? Math.max(starts.data[row * starts.step]!, 1) : 1;
			if (needleLength === 0) {
				// Bytes are counted here if the needles are a column.
				const size = needles.step === 1 ? end - start : countLetters(chars, start, end, utf8);
				result[row] = first <= size + 1 ? first : 0;
				return;
			}
			if (first > end - start + 1) return;
			const at = searcher.find(chars, advance(chars, start, end, first - 1, utf8), end);
			if (at >= 0) result[row] = 1 + countLetters(chars, start, at, utf8);
		});
	};
}

function countSubstrings(kind: SearchKind): Search {
	const { utf8 } = kind;
	return (args, result) => {
		const { haystacks, needles, starts, rows, make } = prepare(args, kind);
		const { chars, offsets, step } = haystacks;
		const isColumn = step === 1 && needles.step === 0;
		eachNeedle(needles, rows, make, (row, searcher, length) => {
			if (length === 0) return;
			const start = offsets[row * step]!;
			const end = offsets[row * step + 1]!;
			const first = starts ? Math.max(starts.data[row * starts.step]!, 1) : 1;
			if (first > end - start + 1 && !isColumn) return;
			let count = 0;
			for (let from = isColumn ? start : advance(chars, start, end, first - 1, utf8); from <= end; ) {
				const at = searcher.find(chars, from, end);
				if (at < 0) break;
				// In a column, the end of the needle has to be behind the start, not the needle itself.
				if (!isColumn || length + countLetters(chars, start, at, utf8) >= first) count++;
				from = at + length;
			}
			result[row] = count;
		});
	};
}

const isLetter = Uint8Array.from({ length: 256 }, (_, byte) => (byte >= 0x80 || /[0-9A-Za-z]/.test(String.fromCharCode(byte)) ? 1 : 0));

function tokenFunction(name: string, fold?: Uint8Array): FunctionDefinition {
	return searchFunction(name, {
		starts: false,
		constantArguments: [1],
		dynamicResult: types.bool,
		execute([haystack, needle], _resultType, rows) {
			if (haystack!.type.id === "fixed_string") refuseFixedString(name);
			// The token is not looked at if there is nothing to search in.
			if (rows === 0) return new ColumnVector("u8", new Uint8Array());
			const token = constantBytes(needle!);
			if (token.some((byte) => !isLetter[byte])) {
				throw new DbError("BAD_ARGUMENTS", "Needle must not contain whitespace or separator characters");
			}
			const result = new Uint8Array(rows);
			const { chars, offsets, step } = textsOf(haystack!.column);
			const finder = new Finder(token, fold);
			const length = token.length;
			for (let row = 0; row < rows; row++) {
				const start = offsets[row * step]!;
				const end = offsets[row * step + 1]!;
				for (let from = start; from < end; ) {
					const at = finder.find(chars, from, end);
					if (at < 0) break;
					if ((at === start || !isLetter[chars[at - 1]!]) && (at + length === end || !isLetter[chars[at + length]!])) {
						result[row] = 1;
						break;
					}
					from = at + Math.max(length, 1);
				}
			}
			return new ColumnVector("u8", result);
		},
	});
}

for (const kind of searchKinds) {
	const isPlain = kind.suffix === "";
	const position = numberSearchFunction(`position${kind.suffix}`, findPositions(kind), isPlain ? ["locate"] : []);
	register(isPlain ? { ...position, anyCase: false } : position);
	if (kind.suffix !== "_utf8") register(numberSearchFunction(`count_substrings${kind.suffix}`, countSubstrings(kind)));
}
register({ ...tokenFunction("has_token"), anyCase: false }, tokenFunction("has_token_case_insensitive", smallAscii));
