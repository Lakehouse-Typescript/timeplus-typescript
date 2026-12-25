import { bytesToString, stringToBytes } from "../bstr.ts";
import { DbError } from "../errors.ts";
import { Finder, smallAscii } from "../search.ts";
import { Regex } from "./regex.ts";
import { findRequired, type Required } from "./required.ts";
import { RegexError, type SyntaxOptions } from "./syntax.ts";

/**
 * A regular expression as the functions of Proton use it: before it runs, a plain search looks for a text that every match must have. Most functions
 * use this one, with its errors and its few oddities; others take a {@link Regex} as it is.
 */
export class QuickRegex {
	readonly required: Required;
	/** Undefined if the required text is all there is to look for. */
	readonly regex: Regex | undefined;
	readonly groups: number;
	readonly #finder: Finder | undefined;

	/** `pattern` is a byte string. `.` matches line ends too unless the options say otherwise. */
	constructor(pattern: string, options: SyntaxOptions = {}) {
		this.required = findRequired(pattern);
		if (!this.required.isAll) this.regex = compile(pattern, { dotAll: true, ...options });
		this.groups = this.regex?.groups ?? 0;
		const { text } = this.required;
		if (text) this.#finder = new Finder(stringToBytes(text), options.caseless ? smallAscii : undefined);
	}

	test(chars: Uint8Array, start: number, end: number): boolean {
		if (this.#finder && this.#finder.find(chars, start, end) < 0) return false;
		return this.regex ? this.regex.test(chars, start, end) : true;
	}

	/**
	 * Finds the first match in `chars[start, end)`. Writes start and end of the match and of as many groups as there is space for to `slots`. For
	 * groups that took no part, and for all that is empty, both are -1.
	 */
	find(chars: Uint8Array, start: number, end: number, slots: Int32Array): boolean {
		const found = this.#finder ? this.#finder.find(chars, start, end) : start;
		if (found < 0) return false;
		if (!this.regex) {
			slots.fill(-1);
			slots[0] = found;
			slots[1] = found + this.required.text.length;
			return true;
		}
		if (!this.regex.find(chars, start, end, start, slots)) return false;
		for (let i = 0; i < slots.length; i += 2) if (slots[i] === slots[i + 1]) slots[i] = slots[i + 1] = -1;
		return true;
	}
}

function compile(pattern: string, options: SyntaxOptions): Regex {
	try {
		return new Regex(pattern, options);
	} catch (error) {
		if (!(error instanceof RegexError)) throw error;
		throw new DbError(
			"CANNOT_COMPILE_REGEXP",
			`OptimizedRegularExpression: cannot compile re2: ${pattern}, error: ${error.message}. Look at https://github.com/google/re2/wiki/Syntax ` +
				"for reference. Please note that if you specify regex as an SQL string literal, the slashes have to be additionally escaped. " +
				"For example, to match an opening brace, write '\\(' -- the first slash is for SQL and the second one is for regex",
		);
	}
}

/** Remembers the last expressions, for functions that get one for each row. */
export class RegexCache {
	readonly #make: (pattern: string) => QuickRegex;
	readonly #known = new Map<string, QuickRegex>();

	constructor(make: (pattern: string) => QuickRegex) {
		this.#make = make;
	}

	get(chars: Uint8Array, start: number, end: number): QuickRegex {
		const pattern = bytesToString(chars, start, end);
		let regex = this.#known.get(pattern);
		if (!regex) {
			regex = this.#make(pattern);
			if (this.#known.size >= 100) this.#known.clear();
			this.#known.set(pattern, regex);
		}
		return regex;
	}
}
