/** The syntax of regular expressions, as RE2 has it, with the same errors. */
import { bytesToString } from "../bstr.ts";
import { promisedLength, readUtf8 } from "../utf8.ts";
import { inRanges, LAST_CHARACTER, negateRanges, normalizeRanges, type Ranges } from "./ranges.ts";
import { foldRanges, lettersLike, unicodeGroup } from "./unicode.ts";

export class RegexError extends Error {
	override readonly name = "RegexError";
}

/** Places between characters; the values are bits. */
export const place = { beginLine: 1, endLine: 2, beginText: 4, endText: 8, wordBoundary: 16, noWordBoundary: 32 } as const;

export type Repeat = "star" | "plus" | "quest";

export type Node =
	| { readonly kind: "empty" }
	/** One character of a set. */
	| { readonly kind: "class"; readonly ranges: Ranges }
	/** One byte of any value, whether or not it is part of a character. */
	| { readonly kind: "byte" }
	| { readonly kind: "place"; readonly place: number }
	| { readonly kind: "concat" | "either"; readonly nodes: readonly Node[] }
	| { readonly kind: Repeat; readonly node: Node; readonly greedy: boolean }
	/** `max` is -1 if there is no limit. */
	| { readonly kind: "repeat"; readonly node: Node; readonly greedy: boolean; readonly min: number; readonly max: number }
	| { readonly kind: "group"; readonly node: Node; readonly index: number };

export interface SyntaxOptions {
	/** Letters match without regard to case. */
	readonly caseless?: boolean;
	/** `.` matches line ends too. */
	readonly dotAll?: boolean;
}

export interface Syntax {
	readonly node: Node;
	/** The number of groups in brackets. */
	readonly groups: number;
	/** Names of groups; index 0 is group 1. */
	readonly names: readonly (string | undefined)[];
}

interface Flags {
	readonly caseless: boolean;
	readonly dotAll: boolean;
	readonly multiline: boolean;
	readonly lazy: boolean;
}

/** What is inside an open bracket so far. */
interface Level {
	readonly flags: Flags;
	/** The number of the group, or -1 if it has none. */
	readonly group: number;
	readonly branches: Node[];
	nodes: Node[];
}

const MOST_REPEATS = 1000;

const ascii = (text: string): Ranges => normalizeRanges(Array.from({ length: text.length }, (_, i) => text.charCodeAt(i)));
const digit = ascii("09");
const space = ascii("\t\n\f\r  ");
const word = ascii("09AZ__az");
const perlClasses: Readonly<Record<string, Ranges>> = { d: digit, s: space, w: word };
const posixClasses: Readonly<Record<string, Ranges>> = {
	alnum: ascii("09AZaz"),
	alpha: ascii("AZaz"),
	ascii: ascii("\0\x7f"),
	blank: ascii("\t\t  "),
	cntrl: ascii("\0\x1f\x7f\x7f"),
	digit,
	graph: ascii("!~"),
	lower: ascii("az"),
	print: ascii(" ~"),
	punct: ascii("!/:@[`{~"),
	space: ascii("\t\r  "),
	upper: ascii("AZ"),
	word,
	xdigit: ascii("09AFaf"),
};
const escapes: Readonly<Record<string, number>> = { a: 7, f: 12, t: 9, n: 10, r: 13, v: 11 };
/** Groups of characters that names of groups can be made of. */
const nameGroups = ["Lu", "Ll", "Lt", "Lm", "Lo", "Nl", "Mn", "Mc", "Nd", "Pc"];

const isDigit = (char: string | undefined) => char !== undefined && char >= "0" && char <= "9";
const isOctal = (char: string | undefined) => char !== undefined && char >= "0" && char <= "7";
const isHex = (code: number) => (code >= 48 && code <= 57) || (code >= 65 && code <= 70) || (code >= 97 && code <= 102);

const plain = (ranges: Ranges): Node => ({ kind: "class", ranges });
const join = (kind: "concat" | "either", nodes: readonly Node[]): Node =>
	nodes.length === 1 ? nodes[0]! : nodes.length === 0 ? { kind: "empty" } : { kind, nodes };

/** How many times the node may be repeated at most, so that its parts are not repeated more than {@link MOST_REPEATS} times. */
function repeatsLeft(node: Node, left: number): number {
	switch (node.kind) {
		case "concat":
		case "either":
			return Math.min(...node.nodes.map((child) => repeatsLeft(child, left)));
		case "repeat": {
			const times = node.max < 0 ? node.min : node.max;
			return repeatsLeft(node.node, times > 0 ? Math.floor(left / times) : left);
		}
		case "star":
		case "plus":
		case "quest":
		case "group":
			return repeatsLeft(node.node, left);
		default:
			return left;
	}
}

class Parser {
	readonly #bytes: Uint8Array;
	/** The same as a byte string, for messages and for a look ahead. */
	readonly #text: string;
	readonly #levels: Level[] = [];
	readonly #names: (string | undefined)[] = [];
	#flags: Flags;
	#at = 0;

	constructor(bytes: Uint8Array, { caseless = false, dotAll = false }: SyntaxOptions) {
		this.#bytes = bytes;
		this.#text = bytesToString(bytes);
		this.#flags = { caseless, dotAll, multiline: false, lazy: false };
	}

	parse(): Syntax {
		this.#open(-1);
		const text = this.#text;
		// Where the last repetition began, if there is nothing behind it.
		let repeated = -1;
		while (this.#at < text.length) {
			const start = this.#at;
			const isRepetition = this.#parseNext();
			if (isRepetition && repeated >= 0) this.#fail("bad repetition operator", text.slice(repeated, this.#at));
			if (isRepetition) this.#repeat(start);
			repeated = isRepetition ? start : -1;
		}
		if (this.#levels.length > 1) this.#fail("missing )", text);
		return { node: this.#closeLevel(), groups: this.#names.length, names: this.#names };
	}

	#fail(message: string, detail = ""): never {
		throw new RegexError(detail ? `${message}: ${detail}` : message);
	}

	/** Reads what comes next. For a repetition it only skips it, and gives true. */
	#parseNext(): boolean {
		const char = this.#text[this.#at]!;
		switch (char) {
			case "(":
				if (this.#text[this.#at + 1] === "?") this.#parseFlags();
				else {
					this.#at++;
					this.#open(this.#newGroup(undefined));
				}
				return false;
			case "|": {
				const level = this.#levels.at(-1)!;
				level.branches.push(join("concat", level.nodes));
				level.nodes = [];
				this.#at++;
				return false;
			}
			case ")": {
				if (this.#levels.length === 1) this.#fail("unexpected )", this.#text);
				const { flags, group } = this.#levels.at(-1)!;
				const node = this.#closeLevel();
				this.#flags = flags;
				this.#push(group < 0 ? node : { kind: "group", node, index: group });
				this.#at++;
				return false;
			}
			case "^":
			case "$":
				this.#at++;
				this.#pushPlace(
					char === "^"
						? this.#flags.multiline
							? place.beginLine
							: place.beginText
						: this.#flags.multiline
							? place.endLine
							: place.endText,
				);
				return false;
			case ".":
				this.#at++;
				this.#push(plain(this.#flags.dotAll ? [0, LAST_CHARACTER] : [0, 9, 11, LAST_CHARACTER]));
				return false;
			case "[":
				this.#push(plain(this.#parseClass()));
				return false;
			case "*":
			case "+":
			case "?":
				this.#at++;
				this.#skipLazy();
				return true;
			case "{":
				if (this.#readCounts(true)) {
					this.#skipLazy();
					return true;
				}
				this.#at++;
				this.#pushCharacter(123);
				return false;
			case "\\":
				this.#parseEscaped();
				return false;
			default:
				this.#pushCharacter(this.#readCharacter());
				return false;
		}
	}

	#open(group: number): void {
		this.#levels.push({ flags: this.#flags, group, branches: [], nodes: [] });
	}

	#newGroup(name: string | undefined): number {
		return this.#names.push(name);
	}

	#closeLevel(): Node {
		const { branches, nodes } = this.#levels.pop()!;
		return join("either", [...branches, join("concat", nodes)]);
	}

	#push(node: Node): void {
		this.#levels.at(-1)!.nodes.push(node);
	}

	#pushPlace(bit: number): void {
		this.#push({ kind: "place", place: bit });
	}

	#pushCharacter(code: number): void {
		const letters = this.#flags.caseless ? lettersLike(code) : undefined;
		this.#push(plain(letters ? normalizeRanges(letters.flatMap((letter) => [letter, letter])) : [code, code]));
	}

	#readCharacter(): number {
		const bytes = this.#bytes;
		const at = this.#at;
		const code = at < bytes.length ? readUtf8(bytes, at, bytes.length) : -1;
		if (code >= 0) {
			this.#at += promisedLength(bytes[at]!);
			return code;
		}
		// Halves of UTF-16 pairs are no characters, but they are allowed here.
		const isHalf = bytes[at] === 0xed && (bytes[at + 1]! & 0xe0) === 0xa0 && (bytes[at + 2]! & 0xc0) === 0x80;
		if (!isHalf) this.#fail("invalid UTF-8");
		this.#at += 3;
		return 0xd000 | ((bytes[at + 1]! & 0x3f) << 6) | (bytes[at + 2]! & 0x3f);
	}

	#checkUtf8(start: number, end: number): void {
		const before = this.#at;
		this.#at = start;
		while (this.#at < end) this.#readCharacter();
		this.#at = before;
	}

	#skipLazy(): void {
		if (this.#text[this.#at] === "?") this.#at++;
	}

	/** Puts the last node into the repetition that begins at `start` and ends here. */
	#repeat(start: number): void {
		const operator = this.#text.slice(start, this.#at);
		const char = operator[0]!;
		const greedy = (operator.length > 1 && operator.endsWith("?")) === this.#flags.lazy;
		let counts: readonly [number, number] | undefined;
		if (char === "{") {
			const end = this.#at;
			this.#at = start;
			counts = this.#readCounts(false);
			this.#at = end;
			const [min, max] = counts!;
			if ((max >= 0 && max < min) || min > MOST_REPEATS || max > MOST_REPEATS) this.#fail("invalid repetition size", operator);
		}
		const { nodes } = this.#levels.at(-1)!;
		const node = nodes.pop();
		if (!node) this.#fail("no argument for repetition operator", operator);
		if (counts) {
			const [min, max] = counts;
			if ((min >= 2 || max >= 2) && repeatsLeft({ kind: "repeat", node, greedy, min, max }, MOST_REPEATS) === 0) {
				this.#fail("invalid repetition size", operator);
			}
			nodes.push({ kind: "repeat", node, greedy, min, max });
			return;
		}
		nodes.push(repeatNode(char === "*" ? "star" : char === "+" ? "plus" : "quest", node, greedy));
	}

	/** Reads `{2}`, `{2,}` or `{2,3}`; anything else is plain text. */
	#readCounts(isTest: boolean): readonly [min: number, max: number] | undefined {
		const text = this.#text;
		let at = this.#at + 1;
		const readNumber = (): number => {
			if (!isDigit(text[at]) || (text[at] === "0" && isDigit(text[at + 1]))) return -1;
			let number = 0;
			for (; isDigit(text[at]); at++) {
				if (number >= 100_000_000) return -1;
				number = number * 10 + Number(text[at]);
			}
			return number;
		};
		const min = readNumber();
		if (min < 0) return undefined;
		let max = min;
		if (text[at] === ",") {
			at++;
			if (text[at] === "}") max = -1;
			else {
				max = readNumber();
				if (max < 0) return undefined;
			}
		}
		if (text[at] !== "}") return undefined;
		if (isTest) this.#at = at + 1;
		return [min, max];
	}

	/** Reads `(?i)`, `(?i:` or `(?P<name>`. */
	#parseFlags(): void {
		const text = this.#text;
		const start = this.#at;
		const wrong = (length: number) => this.#fail("invalid perl operator", text.slice(start, start + length));
		const third = text[start + 2];
		const fourth = text[start + 3];
		// These look at text around the match, which would take too long in general.
		if ((third === "=" || third === "!") && fourth !== undefined) wrong(3);
		if (third === "<" && (fourth === "=" || fourth === "!") && text.length > start + 4) wrong(4);
		if ((third === "P" && fourth === "<" && text.length > start + 4) || (third === "<" && fourth !== undefined)) {
			this.#parseName(start + (third === "P" ? 4 : 3));
			return;
		}
		this.#at = start + 2;
		let flags = this.#flags;
		let isOn = true;
		let hasFlag = false;
		for (;;) {
			if (this.#at >= text.length) wrong(this.#at - start);
			const char = String.fromCodePoint(this.#readCharacter());
			if (char === ":" || char === ")") {
				if (!isOn && !hasFlag) wrong(this.#at - start);
				if (char === ":") this.#open(-1);
				this.#flags = flags;
				return;
			}
			hasFlag = char !== "-";
			if (char === "i") flags = { ...flags, caseless: isOn };
			else if (char === "m") flags = { ...flags, multiline: isOn };
			else if (char === "s") flags = { ...flags, dotAll: isOn };
			else if (char === "U") flags = { ...flags, lazy: isOn };
			else if (char === "-" && isOn) isOn = false;
			else wrong(this.#at - start);
		}
	}

	#parseName(nameStart: number): void {
		const text = this.#text;
		const end = text.indexOf(">", this.#at + 2);
		if (end < 0) {
			this.#checkUtf8(this.#at, text.length);
			this.#fail("invalid named capture group", text.slice(this.#at));
		}
		this.#checkUtf8(nameStart, end);
		const start = this.#at;
		this.#at = nameStart;
		let isName = nameStart < end;
		while (this.#at < end) {
			const code = this.#readCharacter();
			isName &&= nameGroups.some((group) => inRanges(unicodeGroup(group)!, code));
		}
		if (!isName) this.#fail("invalid named capture group", text.slice(start, end + 1));
		this.#at = end + 1;
		this.#open(this.#newGroup(text.slice(nameStart, end)));
	}

	/** Reads what a backslash outside of `[]` begins. */
	#parseEscaped(): void {
		const text = this.#text;
		switch (text[this.#at + 1]) {
			case "b":
			case "B":
				this.#pushPlace(text[this.#at + 1] === "b" ? place.wordBoundary : place.noWordBoundary);
				break;
			case "A":
				this.#pushPlace(place.beginText);
				break;
			case "z":
				this.#pushPlace(place.endText);
				break;
			case "C":
				this.#push({ kind: "byte" });
				break;
			case "Q":
				this.#at += 2;
				while (this.#at < text.length && !text.startsWith("\\E", this.#at)) this.#pushCharacter(this.#readCharacter());
				this.#at = Math.min(this.#at + 2, text.length);
				return;
			default: {
				const group = this.#parseGroup();
				if (group) this.#push(plain(group));
				else this.#pushCharacter(this.#parseEscape());
				return;
			}
		}
		this.#at += 2;
	}

	/** Reads `\d`, `\pL`, `\p{Greek}` and the like, if there is one. */
	#parseGroup(): Ranges | undefined {
		const text = this.#text;
		const char = text[this.#at + 1];
		if (text[this.#at] !== "\\" || char === undefined) return undefined;
		const perl = perlClasses[char.toLowerCase()];
		if (perl && /[dswDSW]/.test(char)) {
			this.#at += 2;
			return this.#grouped(perl, char < "a");
		}
		if (char !== "p" && char !== "P") return undefined;
		const start = this.#at;
		this.#at += 2;
		let name: string;
		if (text[this.#at] === "{") {
			const end = text.indexOf("}", this.#at);
			if (end < 0) {
				this.#checkUtf8(start, text.length);
				this.#fail("invalid character class range", text.slice(start));
			}
			name = text.slice(this.#at + 1, end);
			this.#checkUtf8(this.#at + 1, end);
			this.#at = end + 1;
		} else {
			const nameStart = this.#at;
			if (this.#at < text.length) this.#readCharacter();
			name = text.slice(nameStart, this.#at);
		}
		const isNegated = name.startsWith("^");
		const ranges = unicodeGroup(isNegated ? name.slice(1) : name);
		if (!ranges) return this.#fail("invalid character class range", text.slice(start, this.#at));
		return this.#grouped(ranges, (char === "P") !== isNegated);
	}

	#grouped(ranges: Ranges, isNegated: boolean): Ranges {
		const folded = this.#flags.caseless ? foldRanges(ranges) : ranges;
		return isNegated ? negateRanges(folded) : folded;
	}

	/** Reads one character that is written with a backslash. */
	#parseEscape(): number {
		const text = this.#text;
		const start = this.#at;
		const wrong = () => this.#fail("invalid escape sequence", text.slice(start, this.#at));
		this.#at++;
		if (this.#at >= text.length) return this.#fail("trailing \\");
		let code = this.#readCharacter();
		const char = code < 0x80 ? String.fromCharCode(code) : "";
		if (char && (char === "_" || !/\w/.test(char))) return code;
		if (Object.hasOwn(escapes, char)) return escapes[char]!;
		if (isOctal(char)) {
			if (char !== "0" && !isOctal(text[this.#at])) wrong();
			let value = Number(char);
			for (let i = 0; i < 2 && isOctal(text[this.#at]); i++) value = value * 8 + Number(text[this.#at++]);
			return value;
		}
		if (char !== "x" || this.#at >= text.length) wrong();
		code = this.#readCharacter();
		if (code !== 123) {
			if (this.#at >= text.length) wrong();
			const second = this.#readCharacter();
			if (!isHex(code) || !isHex(second)) wrong();
			return Number.parseInt(String.fromCharCode(code, second), 16);
		}
		let value = 0;
		let count = 0;
		// A brace at the very end counts as text that is not UTF-8.
		for (code = this.#readCharacter(); isHex(code); code = this.#readCharacter()) {
			count++;
			value = value * 16 + Number.parseInt(String.fromCharCode(code), 16);
			if (value > LAST_CHARACTER || this.#at >= text.length) wrong();
		}
		if (code !== 125 || count === 0) wrong();
		return value;
	}

	/** Reads a class in `[]`. */
	#parseClass(): Ranges {
		const text = this.#text;
		const start = this.#at;
		const missing = () => this.#fail("missing ]", text.slice(start));
		const ranges: number[] = [];
		this.#at++;
		const isNegated = text[this.#at] === "^";
		if (isNegated) this.#at++;
		const readOne = (): number => {
			if (this.#at >= text.length) missing();
			return text[this.#at] === "\\" ? this.#parseEscape() : this.#readCharacter();
		};
		for (let isFirst = true; this.#at < text.length && (isFirst || text[this.#at] !== "]"); isFirst = false) {
			const group = this.#parsePosix() ?? (this.#at + 1 < text.length ? this.#parseGroup() : undefined);
			if (group) {
				for (const code of group) ranges.push(code);
				continue;
			}
			const from = this.#at;
			const low = readOne();
			let high = low;
			if (text[this.#at] === "-" && this.#at + 1 < text.length && text[this.#at + 1] !== "]") {
				this.#at++;
				high = readOne();
				if (high < low) this.#fail("invalid character class range", text.slice(from, this.#at));
			}
			for (const code of this.#flags.caseless ? foldRanges([low, high]) : [low, high]) ranges.push(code);
		}
		if (this.#at >= text.length) missing();
		this.#at++;
		const all = normalizeRanges(ranges);
		return isNegated ? negateRanges(all) : all;
	}

	/** Reads `[:alpha:]` or `[:^alpha:]`. */
	#parsePosix(): Ranges | undefined {
		const text = this.#text;
		if (!text.startsWith("[:", this.#at)) return undefined;
		const end = text.indexOf(":]", this.#at + 2);
		if (end < 0) return undefined;
		const isNegated = text[this.#at + 2] === "^";
		const name = text.slice(this.#at + (isNegated ? 3 : 2), end);
		if (!Object.hasOwn(posixClasses, name)) this.#fail("invalid character class range", text.slice(this.#at, end + 2));
		this.#at = end + 2;
		return this.#grouped(posixClasses[name]!, isNegated);
	}
}

/** A repetition; one of a repetition of the same greed is the same as `*`. */
export function repeatNode(kind: Repeat, node: Node, greedy: boolean): Node {
	if ((node.kind === "star" || node.kind === "plus" || node.kind === "quest") && node.greedy === greedy) {
		return node.kind === kind ? node : { kind: "star", node: node.node, greedy };
	}
	return { kind, node, greedy };
}

/** Takes the bytes of a regular expression apart. Throws a {@link RegexError} if there is something wrong with it. */
export function parseRegex(pattern: Uint8Array, options: SyntaxOptions = {}): Syntax {
	return new Parser(pattern, options).parse();
}
