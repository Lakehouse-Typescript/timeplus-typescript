import { Lexer, Token } from "../src/parser/lexer.ts";
import type { CorpusQuery } from "./parser-corpus.ts";

/** Breaks queries at random places. */

/** Splits a query into its tokens, each with the space in front of it. */
function split(query: string): string[] {
	const lexer = new Lexer(query);
	const tokens: string[] = [];
	let start = 0;
	for (let type = lexer.next(); type < Token.EndOfStream; type = lexer.next()) {
		if (type === Token.Whitespace || type === Token.Comment) continue;
		tokens.push(query.slice(start, lexer.end));
		start = lexer.end;
	}
	return tokens;
}

export class Mutator {
	#seed: number;
	readonly #queries: readonly CorpusQuery[];

	constructor(seed: number, queries: readonly CorpusQuery[]) {
		this.#seed = seed;
		this.#queries = queries.filter(({ text }) => text.length < 1000);
	}

	#random(limit: number): number {
		this.#seed = (Math.imul(this.#seed, 1103515245) + 12345) & 0x7fffffff;
		return (this.#seed >> 8) % limit;
	}

	#pick(): CorpusQuery {
		return this.#queries[this.#random(this.#queries.length)]!;
	}

	/** A token of any query. */
	#token(): string {
		const tokens = split(this.#pick().text);
		return ` ${tokens[this.#random(tokens.length)] ?? ""}`;
	}

	/** Takes a query and changes one or two of its tokens. */
	next(): CorpusQuery {
		const { source, text } = this.#pick();
		const tokens = split(text);
		for (let changes = 1 + this.#random(2); changes > 0 && tokens.length > 0; changes--) {
			const at = this.#random(tokens.length);
			const token = tokens[at]!;
			switch (this.#random(6)) {
				case 0:
					tokens.splice(at, 1);
					break;
				case 1:
					tokens.splice(at, 0, token.startsWith(" ") ? token : ` ${token}`);
					break;
				case 2:
					tokens.splice(at, 2, tokens[at + 1] ?? "", token);
					break;
				case 3:
					tokens[at] = this.#token();
					break;
				case 4:
					tokens.splice(at, 0, this.#token());
					break;
				default:
					tokens.length = at + 1;
			}
		}
		return { source, text: tokens.join("") };
	}
}
