import type { ByteString } from "../../common/bstr.ts";
import { stringToBytes } from "../../common/bstr.ts";
import { DbError } from "../../common/errors.ts";
import { nameRule } from "../../parser/identifiers.ts";
import { Token } from "../../parser/lexer.ts";
import { numberRule } from "../../parser/literals.ts";
import { keyword, Parser, type Rule, rule } from "../../parser/parser.ts";
import { type JsonDocument, JsonKind } from "../../serialization/json-document.ts";

/** One step of a path such as `$.a[0, 2 to 5][*]`. */
type Step =
	| { readonly kind: "root" }
	| { readonly kind: "member"; readonly name: Uint8Array }
	/** Positions from the first to the one before the second. */
	| { readonly kind: "ranges"; readonly ranges: readonly (readonly [number, number])[] }
	| { readonly kind: "all" };

export type JsonPath = readonly Step[];

const to = keyword("TO");

const rootRule: Rule<Step> = rule("JSONPath root", (parser) => {
	if (parser.type !== Token.DollarSign) return undefined;
	parser.pos++;
	return { kind: "root" };
});

const memberRule: Rule<Step> = rule("JSONPath member access", (parser) => {
	if (parser.type !== Token.Dot) return undefined;
	parser.pos++;
	const name = nameRule(parser);
	return name === undefined ? undefined : { kind: "member", name: stringToBytes(name) };
});

const float = new Float64Array(1);
const floatWords = new Uint32Array(float.buffer);

/** A number as a position. Proton takes the lower 32 bits of whatever it has read. */
function parsePosition(parser: Parser): number | undefined {
	const value = numberRule(parser)?.value;
	if (value?.type === "uint64" || value?.type === "int64") return Number(BigInt.asUintN(32, value.value));
	if (value?.type !== "float64") return undefined;
	float[0] = value.value;
	return floatWords[0]!;
}

const rangesRule: Rule<Step> = rule("JSONPath range", (parser) => {
	if (parser.type !== Token.OpeningSquareBracket) return undefined;
	parser.pos++;
	const ranges: [number, number][] = [];
	while (parser.type !== Token.ClosingSquareBracket) {
		if (parser.type !== Token.Number) return undefined;
		const first = parsePosition(parser);
		if (first === undefined) return undefined;
		let end: number | undefined;
		if (parser.type === Token.Comma || parser.type === Token.ClosingSquareBracket) end = (first + 1) >>> 0;
		else if (parser.type === Token.BareWord && parser.keyword(to)) end = parsePosition(parser);
		if (end === undefined) return undefined;
		if (first >= end) {
			throw new DbError("BAD_ARGUMENTS", `Start of range must be greater than end of range, however ${first} >= ${end}`);
		}
		ranges.push([first, end]);
		if (parser.type !== Token.ClosingSquareBracket) parser.pos++;
	}
	parser.pos++;
	return ranges.length > 0 ? { kind: "ranges", ranges } : undefined;
});

const allRule: Rule<Step> = rule("JSONPath star", (parser) =>
	parser.tokens(Token.OpeningSquareBracket, Token.Asterisk, Token.ClosingSquareBracket) ? { kind: "all" } : undefined,
);

const queryRule: Rule<Step[]> = rule("JSONPath query", (parser) => {
	const root = rootRule(parser);
	if (!root) return undefined;
	const steps = [root];
	for (;;) {
		const step = memberRule(parser) ?? rangesRule(parser) ?? allRule(parser);
		if (!step) return parser.isEnd() ? steps : undefined;
		steps.push(step);
	}
});

const pathRule: Rule<Step[]> = rule("JSONPath", (parser) => queryRule(parser));

export function parseJsonPath(text: ByteString, maxDepth: number): JsonPath {
	const path = pathRule(new Parser(text, 0, { maxDepth }, false));
	if (!path) throw new DbError("BAD_ARGUMENTS", "Unable to parse JSONPath");
	return path;
}

/** Finds the values that a path leads to, one after the other. */
export class JsonPathWalker {
	readonly #path: JsonPath;
	/** For each step: the value it led to, the position in the array, the range that this is in, and if it has no more values. */
	readonly #found: number[];
	readonly #positions: number[];
	readonly #ranges: number[];
	readonly #isDone: boolean[];
	/** The value at a position that was looked for last, from which the next ones are near. */
	readonly #known: { array: number; position: number; at: number }[];
	#document!: JsonDocument;
	#current = 0;

	constructor(path: JsonPath) {
		this.#path = path;
		this.#found = path.map(() => 0);
		this.#positions = path.map(() => 0);
		this.#ranges = path.map(() => 0);
		this.#isDone = path.map(() => false);
		this.#known = path.map(() => ({ array: -1, position: 0, at: 0 }));
	}

	start(document: JsonDocument): void {
		this.#document = document;
		this.#current = 0;
		for (let i = 0; i < this.#path.length; i++) {
			this.#reset(i);
			this.#known[i]!.array = -1;
		}
	}

	/** The number of the next value in the document, or -1 if there are no more. */
	next(): number {
		while (this.#current >= 0) {
			let at = this.#current === 0 ? 0 : this.#found[this.#current - 1]!;
			for (let i = this.#current; i < this.#path.length; i++) {
				at = this.#visit(i, at);
				this.#found[i] = at;
				this.#current = i;
				if (at < 0) break;
			}
			this.#advance();
			if (at >= 0) return at;
		}
		return -1;
	}

	#reset(index: number): void {
		const step = this.#path[index]!;
		this.#isDone[index] = false;
		this.#ranges[index] = 0;
		this.#positions[index] = step.kind === "ranges" ? step.ranges[0]![0] : 0;
	}

	#visit(index: number, from: number): number {
		const step = this.#path[index]!;
		const document = this.#document;
		if (step.kind === "root") {
			this.#isDone[index] = true;
			return from;
		}
		if (step.kind === "member") {
			this.#isDone[index] = true;
			return document.kind(from) === JsonKind.object ? document.find(from, step.name) : -1;
		}
		if (document.kind(from) !== JsonKind.array) {
			this.#isDone[index] = true;
			return -1;
		}
		const position = this.#positions[index]!;
		const isInside = position < document.size(from);
		if (step.kind === "all") this.#isDone[index] = !isInside;
		else {
			const range = this.#ranges[index]!;
			this.#isDone[index] = range + 1 === step.ranges.length && position + 1 === step.ranges[range]![1];
		}
		if (!isInside) return -1;
		const known = this.#known[index]!;
		if (known.array !== from || known.position > position) Object.assign(known, { array: from, position: 0, at: from + 1 });
		for (; known.position < position; known.position++) known.at = document.next(known.at);
		return known.at;
	}

	/** Goes back to the last step that has more values. */
	#advance(): void {
		while (this.#current >= 0 && this.#isDone[this.#current]) this.#reset(this.#current--);
		if (this.#current < 0) return;
		const step = this.#path[this.#current]!;
		const position = ++this.#positions[this.#current]!;
		if (step.kind !== "ranges" || position !== step.ranges[this.#ranges[this.#current]!]![1]) return;
		this.#positions[this.#current] = step.ranges[++this.#ranges[this.#current]!]![0];
	}
}
