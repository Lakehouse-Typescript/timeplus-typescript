/** Texts that match a pattern of LIKE or a regular expression. */
import { type Column, ColumnVector } from "../../columns/index.ts";
import { bytesToString, stringToBytes } from "../../common/bstr.ts";
import { DbError } from "../../common/errors.ts";
import { compileLike, likeSubstring, QuickRegex } from "../../common/regex/index.ts";
import { types } from "../../types/index.ts";
import { register } from "../core/define.ts";
import type { FunctionDefinition } from "../function.ts";
import { type Searcher, searchFunction, searchKinds, searchRows } from "./string-search.ts";
import { type Texts, textsOf } from "./texts.ts";

interface MatchOptions {
	readonly like?: boolean;
	readonly caseless?: boolean;
	readonly negate?: boolean;
	readonly aliases?: readonly string[];
}

/** A pattern in the form in which it is matched: a text to search for first, and an expression to check what has it, if that is needed. */
export class Matcher {
	readonly #regex: QuickRegex | undefined;
	readonly #searcher: Searcher | undefined;
	/** The length of the text to search for. */
	readonly #length: number;

	constructor(pattern: string, like: boolean, caseless: boolean) {
		const substring = like ? likeSubstring(pattern) : undefined;
		if (substring === undefined) this.#regex = like ? compileLike(pattern, caseless) : new QuickRegex(pattern, { caseless });
		const text = stringToBytes(substring ?? this.#regex!.required.text);
		this.#length = text.length;
		if (text.length > 0) this.#searcher = searchKinds[caseless ? 3 : 1]!.searcher(text);
	}

	/** Checks one text. An empty text to search for is not found in an empty one. */
	test(chars: Uint8Array, start: number, end: number): boolean {
		const at = this.#searcher ? this.#searcher.find(chars, start, end) : start;
		if (at < 0) return false;
		if (!this.#regex) return this.#length > 0 || end > start;
		return this.#check(chars, start, end, at);
	}

	#check(chars: Uint8Array, start: number, end: number, at: number): boolean {
		const { regex, required } = this.#regex!;
		return !regex || regex.test(chars, start, end, required.isPrefix && this.#length > 0 ? at : start);
	}

	/** Calls `found` for the rows that match. */
	testAll(texts: Texts, rows: number, found: (row: number) => void): void {
		const { chars, offsets } = texts;
		const regex = this.#regex?.regex;
		if (this.#searcher) {
			searchRows(this.#searcher, this.#length, texts, rows, (row, at) => {
				if (!this.#regex || this.#check(chars, offsets[row]!, offsets[row + 1]!, at)) found(row);
			});
		} else for (let row = 0; row < rows; row++) if (!regex || regex.test(chars, offsets[row]!, offsets[row + 1]!)) found(row);
	}
}

/** Makes matchers for patterns and remembers the last ones. */
export function matcherCache(like: boolean, caseless: boolean): (chars: Uint8Array, start: number, end: number) => Matcher {
	const known = new Map<string, Matcher>();
	return (chars, start, end) => {
		const pattern = bytesToString(chars, start, end);
		let matcher = known.get(pattern);
		if (!matcher) {
			if (known.size >= 100) known.clear();
			matcher = new Matcher(pattern, like, caseless);
			known.set(pattern, matcher);
		}
		return matcher;
	};
}

function matchFunction(name: string, { like = false, caseless = false, negate = false, aliases }: MatchOptions): FunctionDefinition {
	return searchFunction(name, {
		aliases,
		starts: false,
		dynamicResult: types.bool,
		execute([haystack, needle], _resultType, rows): Column {
			const texts = textsOf(haystack!.column);
			const patterns = textsOf(needle!.column);
			const result = new Uint8Array(rows);
			if (texts.step === 0 && patterns.step === 1) {
				throw new DbError("ILLEGAL_COLUMN", `Function '${name}' doesn't support search with non-constant needles in constant haystack`);
			}
			const { chars, offsets, step } = patterns;
			if (step === 0 && texts.step === 1) {
				if (rows > 0)
					new Matcher(bytesToString(chars, offsets[0]!, offsets[1]!), like, caseless).testAll(texts, rows, (row) => {
						result[row] = 1;
					});
			} else {
				const matcherFor = matcherCache(like, caseless);
				for (let row = 0; row < rows; row++) {
					const matcher = matcherFor(chars, offsets[row * step]!, offsets[row * step + 1]!);
					result[row] = matcher.test(texts.chars, texts.offsets[row * texts.step]!, texts.offsets[row * texts.step + 1]!) ? 1 : 0;
				}
			}
			if (negate) for (let row = 0; row < rows; row++) result[row]! ^= 1;
			return new ColumnVector("u8", result);
		},
	});
}

register(
	matchFunction("like", { like: true }),
	matchFunction("not_like", { like: true, negate: true }),
	matchFunction("ilike", { like: true, caseless: true }),
	matchFunction("not_ilike", { like: true, caseless: true, negate: true }),
	matchFunction("match", { aliases: ["regexp_matches"] }),
);
