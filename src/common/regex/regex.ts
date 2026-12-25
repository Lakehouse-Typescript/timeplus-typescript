import { stringToBytes } from "../bstr.ts";
import { Finder } from "../search.ts";
import { Dfa } from "./dfa.ts";
import { GroupFinder } from "./groups.ts";
import { compileProgram, literalPrefix, type Program, startsAtText } from "./program.ts";
import { parseRegex, type SyntaxOptions } from "./syntax.ts";

/**
 * A regular expression as RE2 has it, for texts that are bytes. Characters are those of UTF-8; bytes that are not part of any match nothing but `\C`.
 * The time for a search is linear in the length of the text.
 *
 * Every method takes a text as `chars[start, end)`, and gives positions in `chars`.
 */
export class Regex {
	/** The number of groups in brackets. */
	readonly groups: number;
	/** The names of groups, or undefined; index 0 is group 1. */
	readonly names: readonly (string | undefined)[];
	readonly #program: Program;
	readonly #makeBackward: () => Program;
	readonly #forward: Dfa;
	#backward: Dfa | undefined;
	#groupFinder: GroupFinder | undefined;
	/** What each match begins with. */
	readonly #prefix: Finder | undefined;
	/** The expression is nothing but its prefix. */
	readonly #isPlain: boolean;
	readonly #isFixed: boolean;

	/** Throws a {@link RegexError} with the text that RE2 has for it if the pattern is not right. */
	constructor(pattern: string | Uint8Array, options: SyntaxOptions = {}) {
		const { node, groups, names } = parseRegex(typeof pattern === "string" ? stringToBytes(pattern) : pattern, options);
		this.groups = groups;
		this.names = names;
		this.#program = compileProgram(node);
		this.#makeBackward = () => compileProgram(node, true);
		this.#forward = new Dfa(this.#program, false);
		this.#isFixed = startsAtText(node);
		const { bytes, isAll } = literalPrefix(node);
		this.#prefix = bytes.length > 0 ? new Finder(Uint8Array.from(bytes)) : undefined;
		this.#isPlain = isAll && bytes.length > 0;
	}

	/** Whether there is a match anywhere behind `from`. */
	test(chars: Uint8Array, start: number, end: number, from = start): boolean {
		if (this.#isFixed) return from === start && this.#forward.findEnd(chars, start, from, end, true, true) >= 0;
		let at = from;
		if (this.#prefix) {
			at = this.#prefix.find(chars, from, end);
			if (at < 0 || this.#isPlain) return at >= 0;
		}
		return this.#forward.findEnd(chars, start, at, end, false, true) >= 0;
	}

	/**
	 * Finds the first match behind `from`. Writes start and end of the match and of as many groups as there is space for to `slots`; those of
	 * groups that took no part are -1.
	 */
	find(chars: Uint8Array, start: number, end: number, from: number, slots: Int32Array): boolean {
		let at = from;
		if (this.#isFixed && from !== start) return false;
		if (this.#prefix) {
			at = this.#prefix.find(chars, from, end);
			if (at < 0) return false;
			if (this.#isPlain) {
				slots[0] = at;
				slots[1] = at + this.#prefix.needle.length;
				return true;
			}
		}
		const matchEnd = this.#forward.findEnd(chars, start, at, end, this.#isFixed, false);
		if (matchEnd < 0) return false;
		let matchStart = at;
		if (!this.#isFixed && matchEnd > at) {
			this.#backward ??= new Dfa(this.#makeBackward(), true);
			matchStart = this.#backward.findStart(chars, start, end, at, matchEnd);
		}
		slots[0] = matchStart;
		slots[1] = matchEnd;
		if (slots.length > 2) {
			this.#groupFinder ??= new GroupFinder(this.#program);
			this.#groupFinder.find(chars, start, end, matchStart, matchEnd, slots);
		}
		return true;
	}

	/** Whether the whole text is a match. */
	testAll(chars: Uint8Array, start: number, end: number): boolean {
		this.#backward ??= new Dfa(this.#makeBackward(), true);
		return this.#backward.findStart(chars, start, end, start, end) === start;
	}
}
