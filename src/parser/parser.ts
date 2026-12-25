import { fromClickhouseName } from "./clickhouse-names.ts";
import { DbError } from "../common/errors.ts";
import { Lexer, Token, tokenNames } from "./lexer.ts";

/**
 * The parser is a set of rules, functions that read a part of a query at the current token and give back what they made of it.
 * A rule that does not match gives `undefined` and leaves the position where it was, so the next one can be tried.
 * On the way the parser notes what it looked for at the last token it reached; that is the list of a syntax error.
 */

// Descriptions of what can stand at a place

/** Each description has a number. The same text can have more than one of them, and then it is listed more than once. */
const descriptions: string[] = [];
const descriptionIds = new Map<string, number>();

function newDescription(text: string): number {
	return descriptions.push(text) - 1;
}

/** The number of a description. */
export function describe(text: string): number {
	let id = descriptionIds.get(text);
	if (id === undefined) descriptionIds.set(text, (id = newDescription(text)));
	return id;
}

/** One or more words that have to follow each other, in any case. */
export interface Keyword {
	readonly text: string;
	/** In lower case. */
	readonly words: readonly string[];
	/** For each word the description of the text that starts with it. */
	readonly ids: readonly number[];
}

function makeKeyword(text: string, describeRest: (text: string) => number): Keyword {
	const words = text.split(" ");
	return { text, words: words.map((word) => word.toLowerCase()), ids: words.map((_, i) => describeRest(words.slice(i).join(" "))) };
}

const keywords = new Map<string, Keyword>();
const namedKeywords = new Map<string, Keyword>();

/** A keyword. Its description is shared with all other descriptions of the same text. */
export function keyword(text: string): Keyword {
	let known = keywords.get(text);
	if (!known) {
		// Only the whole text is shared: the rest of `ORDER BY` is not the rest of `GROUP BY`.
		const shared = describe(text);
		known = makeKeyword(text, (rest) => (rest === text ? shared : newDescription(rest)));
		keywords.set(text, known);
	}
	return known;
}

/** A keyword of the common table of keywords, which has descriptions of its own. */
export function namedKeyword(text: string): Keyword {
	let known = namedKeywords.get(text);
	if (!known) namedKeywords.set(text, (known = makeKeyword(text, newDescription)));
	return known;
}

const tokenDescriptions = tokenNames.map(describe);
const tokenRule = describe("token");
const tokenSequenceRule = describe("token sequence");

// The parser

export interface ParserOptions {
	/** How deep rules may be nested. 0 means no limit. */
	maxDepth?: number;
	/** The longest query in bytes. 0 means no limit. */
	maxSize?: number;
	/** `INSERT … FORMAT name SETTINGS …` takes settings after the format. */
	allowSettingsAfterFormat?: boolean;
	/** Take the names of types and functions as ClickHouse writes them. */
	clickhouseCompatible?: boolean;
}

export const DEFAULT_MAX_DEPTH = 1000;

/** What was expected at the furthest place. */
interface Notes {
	at: number;
	expected: readonly number[];
}

export class Parser {
	/** The text of all queries. */
	readonly sql: string;
	readonly options: Readonly<ParserOptions>;
	/** Number of the current token. */
	pos = 0;
	depth = 0;
	readonly #maxDepth: number;
	readonly #lexer: Lexer;
	// Tokens that were read so far, without white space and comments.
	readonly #types: number[] = [];
	readonly #begins: number[] = [];
	readonly #ends: number[] = [];

	#furthest = -1;
	#expected: number[] = [];
	/** For each description the last round it was added in; a new round starts when the parser gets further. */
	#seen: number[] = [];
	#round = 1;
	/** Not 0 while no notes are taken. */
	#silent: number;

	/** Without notes it is quicker, but cannot tell what was expected. */
	constructor(sql: string, start = 0, options: ParserOptions = {}, takesNotes = true) {
		this.#silent = takesNotes ? 0 : 1;
		this.sql = sql;
		this.options = options;
		this.#maxDepth = options.maxDepth ?? DEFAULT_MAX_DEPTH;
		this.#lexer = new Lexer(sql, start, sql.length, options.maxSize ?? 0);
	}

	// Tokens

	/** Reads tokens up to the number `index`; gives the number of the last token if the text ends before. */
	#load(index: number): number {
		const types = this.#types;
		while (index >= types.length) {
			const last = types.length - 1;
			if (last >= 0 && types[last] === Token.EndOfStream) return last;
			const type = this.#lexer.next();
			if (type === Token.Whitespace || type === Token.Comment) continue;
			types.push(type);
			this.#begins.push(this.#lexer.begin);
			this.#ends.push(this.#lexer.end);
		}
		return index;
	}

	#index(): number {
		return this.pos < this.#types.length ? this.pos : this.#load(this.pos);
	}

	/** Kind of the current token, a value of {@link Token}. */
	get type(): number {
		return this.#types[this.#index()]!;
	}

	/** Where the current token starts in {@link sql}. */
	get begin(): number {
		return this.#begins[this.#index()]!;
	}

	/** Where the current token ends in {@link sql}. */
	get end(): number {
		return this.#ends[this.#index()]!;
	}

	/** Text of the current token. */
	get text(): string {
		const index = this.#index();
		return this.sql.slice(this.#begins[index]!, this.#ends[index]!);
	}

	/** The token with a number, for messages. */
	tokenAt(index: number): { type: number; begin: number; end: number } {
		const at = this.#load(index);
		return { type: this.#types[at]!, begin: this.#begins[at]!, end: this.#ends[at]! };
	}

	/** Text of the tokens from the one with the number `start` to the current one, without the space between them. */
	textSince(start: number): string {
		let text = "";
		for (let i = start; i < this.pos; i++) {
			const { begin, end } = this.tokenAt(i);
			text += this.sql.slice(begin, end);
		}
		return text;
	}

	/** The last token that was looked at. */
	lastToken(): { type: number; begin: number; end: number } {
		return this.tokenAt(Math.max(this.#types.length - 1, 0));
	}

	isEnd(): boolean {
		return this.type === Token.EndOfStream;
	}

	/** Tells if the current token is neither the end nor an error. */
	isValid(): boolean {
		return this.type < Token.EndOfStream;
	}

	// What was expected

	/** Notes that something with this description could stand at the current token, or at another place. */
	expect(id: number, at = this.#begins[this.#index()]!): void {
		if (this.#silent > 0) return;
		if (at < this.#furthest) return;
		if (at > this.#furthest) {
			this.#furthest = at;
			this.#expected = [];
			this.#round++;
		} else if (this.#seen[id] === this.#round) return;
		this.#seen[id] = this.#round;
		this.#expected.push(id);
	}

	/** The descriptions of all that could stand at the last token. */
	expected(): string[] {
		return this.#expected.map((id) => descriptions[id]!);
	}

	/** The notes taken so far, to go back to them with {@link setNotes}. */
	notes(): Notes {
		return { at: this.#furthest, expected: [...this.#expected] };
	}

	setNotes({ at, expected }: Notes): void {
		this.#furthest = at;
		this.#expected = [...expected];
		this.#round++;
		for (const id of expected) this.#seen[id] = this.#round;
	}

	/** Runs a part of the parser without taking notes of what it expects. */
	silently<T>(run: () => T): T {
		this.#silent++;
		const result = run();
		this.#silent--;
		return result;
	}

	// Depth

	enter(): void {
		this.depth++;
		if (this.depth > this.#maxDepth && this.#maxDepth > 0) {
			throw new DbError(
				"TOO_DEEP_RECURSION",
				`Maximum parse depth (${this.#maxDepth}) exceeded. Consider rising max_parser_depth parameter.`,
			);
		}
	}

	leave(): void {
		this.depth--;
	}

	/** The name of a function as Proton knows it. */
	functionName(name: string): string {
		return this.options.clickhouseCompatible ? fromClickhouseName(name) : name;
	}

	// Small rules that are used everywhere

	/** Reads a keyword. Without a hint only its words are noted, and those just in front of another word. */
	keyword(keyword: Keyword, hint = true): boolean {
		if (hint) this.expect(keyword.ids[0]!);
		this.enter();
		this.depth--;
		if (this.type !== Token.BareWord) return false;
		const start = this.pos;
		const { words, ids } = keyword;
		for (let i = 0; i < words.length; i++) {
			this.expect(ids[i]!);
			if (!this.isWord(words[i]!)) {
				this.pos = start;
				return false;
			}
			this.pos++;
		}
		return true;
	}

	/** Reads a keyword without noting that it was expected. */
	quietKeyword(keyword: Keyword): boolean {
		return this.silently(() => this.keyword(keyword));
	}

	/** Notes that any of these words could stand here, as the sum of looking for each of them. */
	expectWords(words: readonly Keyword[]): void {
		if (this.#silent > 0 || this.begin < this.#furthest) return;
		for (const word of words) this.expect(word.ids[0]!);
	}

	/** Tells if the current token is this word, which is given in lower case. */
	isWord(word: string): boolean {
		const index = this.#index();
		if (this.#types[index] !== Token.BareWord) return false;
		const begin = this.#begins[index]!;
		if (this.#ends[index]! - begin !== word.length) return false;
		const { sql } = this;
		for (let i = 0; i < word.length; i++) {
			const code = sql.charCodeAt(begin + i);
			if ((code >= 65 && code <= 90 ? code | 32 : code) !== word.charCodeAt(i)) return false;
		}
		return true;
	}

	/** Looks for a keyword without going past it. */
	peekKeyword(keyword: Keyword): boolean {
		const start = this.pos;
		const found = this.keyword(keyword);
		this.pos = start;
		return found;
	}

	/** Reads a token of one kind. */
	token(type: number, hint = true): boolean {
		if (hint) this.expect(tokenRule);
		this.enter();
		this.depth--;
		if (this.type !== type) {
			if (hint) this.expect(tokenDescriptions[type]!);
			return false;
		}
		this.pos++;
		return true;
	}

	/** Reads several tokens that follow each other. */
	tokens(...types: number[]): boolean {
		this.expect(tokenSequenceRule);
		this.enter();
		this.depth--;
		const start = this.pos;
		for (const type of types) {
			if (this.type !== type) {
				this.expect(tokenDescriptions[type]!);
				this.pos = start;
				return false;
			}
			this.pos++;
		}
		return true;
	}
}

/** Reads a part of a query; `undefined` if it is not there. Without a hint the name of the rule is not noted as expected. */
export type Rule<T> = (parser: Parser, hint?: boolean) => T | undefined;

/** Makes a rule. `name` is how syntax errors call it. */
export function rule<T>(name: string, parse: (parser: Parser, hint: boolean) => T | undefined): Rule<T> {
	const id = describe(name);
	return (parser, hint = true) => {
		if (hint) parser.expect(id);
		const start = parser.pos;
		parser.enter();
		const result = parse(parser, hint);
		parser.depth--;
		if (result === undefined) parser.pos = start;
		return result;
	};
}

/** Reads something and goes back if it does not match, for steps inside of a rule. */
export function attempt<T>(parser: Parser, parse: () => T | undefined): T | undefined {
	const start = parser.pos;
	const result = parse();
	if (result === undefined) parser.pos = start;
	return result;
}

/** Tries rules one after the other. They are given by a function because files of rules need each other. */
export function firstOf<T>(getRules: () => readonly Rule<T>[]): Rule<T> {
	let rules: readonly Rule<T>[] | undefined;
	return (parser) => {
		rules ??= getRules();
		for (const next of rules) {
			const result = next(parser);
			if (result !== undefined) return result;
		}
		return undefined;
	};
}

/** Tries a rule for each word: the first word that is there decides. */
export function parseClauses(parser: Parser, clauses: readonly (readonly [Keyword, (parser: Parser) => boolean])[]): boolean {
	const waiting = new Set(clauses);
	for (let found = true; found; ) {
		found = false;
		for (const clause of waiting) {
			if (!parser.keyword(clause[0])) continue;
			if (!clause[1](parser)) return false;
			waiting.delete(clause);
			found = true;
			break;
		}
	}
	return true;
}

const comma = (parser: Parser): boolean => parser.token(Token.Comma, false);

/** The separator of a list whose elements just follow each other. */
export const noSeparator = (): boolean => true;

/** Reads elements with a separator between them; `undefined` if there are none and `allowEmpty` is not set. */
export function parseMany<T>(
	parser: Parser,
	element: (parser: Parser) => T | undefined,
	separator: (parser: Parser) => boolean = comma,
	allowEmpty = true,
): T[] | undefined {
	const elements: T[] = [];
	for (;;) {
		const start = parser.pos;
		const next = elements.length === 0 || separator(parser) ? element(parser) : undefined;
		if (next === undefined) {
			parser.pos = start;
			return elements.length > 0 || allowEmpty ? elements : undefined;
		}
		elements.push(next);
	}
}

/** Makes a rule for a list. */
export function list<T>(element: (parser: Parser) => T | undefined, separator = comma, allowEmpty = true): Rule<T[]> {
	return rule("list of elements", (parser) => parseMany(parser, element, separator, allowEmpty));
}
