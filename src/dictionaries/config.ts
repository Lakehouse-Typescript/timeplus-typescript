import { encodeUtf8 } from "../common/bstr.ts";
import { DbError, SystemError } from "../common/errors.ts";
import type { Expression, KeyValuePair } from "../parser/ast.ts";
import type { ConfigNode } from "../server/config/node.ts";
import type { NamedCollection } from "../storage/named-collections.ts";

const trueTexts = new Set(["true", "yes", "on"]);
const falseTexts = new Set(["false", "no", "off"]);

function syntaxError(message: string): never {
	throw new SystemError(0, `Syntax error: ${message}`);
}

/** Named values as they stand in the brackets of `SOURCE(FILE(…))` or `LAYOUT(CACHE(…))`; a value can have more of them inside. */
export class Options {
	readonly #path: string;
	readonly #entries: readonly (readonly [name: string, value: string | Options])[];

	/** `path` is how messages call it. */
	constructor(path: string, entries: readonly (readonly [name: string, value: string | Options])[] = []) {
		this.#path = path;
		this.#entries = entries;
	}

	/** Takes the pairs of a definition. `textOf` gives the text of a value. */
	static of(path: string, pairs: readonly KeyValuePair[], textOf: (value: Expression) => string): Options {
		return new Options(
			path,
			pairs.map(({ key, value }) => [key, Array.isArray(value) ? Options.of(`${path}.${key}`, value, textOf) : textOf(value)]),
		);
	}

	/** Takes the elements in an element of a file. */
	static ofNode(path: string, { children }: ConfigNode): Options {
		const counts = new Map<string, number>();
		return new Options(
			path,
			children.map((child) => {
				const name = encodeUtf8(child.name);
				const count = counts.get(name) ?? 0;
				counts.set(name, count + 1);
				const place = `${path}.${name}${count > 0 ? `[${count}]` : ""}`;
				return [name, child.children.length > 0 ? Options.ofNode(place, child) : encodeUtf8(child.text)];
			}),
		);
	}

	/** How messages call it. */
	get path(): string {
		return this.#path;
	}

	get names(): readonly string[] {
		return this.#entries.map(([name]) => name);
	}

	has(name: string): boolean {
		return this.#entries.some(([known]) => known === name);
	}

	/** Values that have the same name, in order. */
	inner(name: string): Options[] {
		return this.#entries.flatMap(([known, value]) => (known === name && value instanceof Options ? [value] : []));
	}

	/** What is inside of all values whose names begin with `start`. */
	groups(start = ""): Options[] {
		return this.#entries
			.filter(([name]) => name.startsWith(start))
			.map(([name, value]) => (value instanceof Options ? value : new Options(`${this.#path}.${name}`)));
	}

	/** What is inside of a value; nothing if it is not there. */
	part(name: string): Options {
		return this.inner(name)[0] ?? new Options(`${this.#path}.${name}`);
	}

	/** All texts inside in a row. */
	get #allText(): string {
		return this.#entries.map(([, value]) => (value instanceof Options ? value.#allText : value)).join("");
	}

	/** The first value of the name wins. */
	#find(name: string): string | undefined {
		const found = this.#entries.find(([known]) => known === name)?.[1];
		return found instanceof Options ? found.#allText : found;
	}

	/** Throws if there is no value and no `other` one is given. */
	text(name: string, other?: string): string {
		return this.#find(name) ?? other ?? this.missing(name);
	}

	protected missing(name: string): never {
		throw new SystemError(0, `Not found: ${this.#path}.${name}`);
	}

	number(name: string, other?: number): number {
		const text = this.#find(name);
		if (text === undefined && other !== undefined) return other;
		const digits = this.text(name);
		if (/^\+?\d+$/.test(digits)) return Number(digits);
		if (/^0x[\da-f]+$/i.test(digits)) return Number.parseInt(digits, 16);
		return syntaxError(`Not a valid unsigned integer: ${digits}`);
	}

	float(name: string, other: number): number {
		const text = this.#find(name);
		if (text === undefined) return other;
		const value = Number(text.trim() || Number.NaN);
		return Number.isNaN(value) ? syntaxError(`Not a valid floating-point number: ${text}`) : value;
	}

	flag(name: string, other: boolean): boolean {
		const text = this.#find(name)?.toLowerCase();
		if (text === undefined) return other;
		if (trueTexts.has(text)) return true;
		if (falseTexts.has(text)) return false;
		return /^[+-]?\d+$/.test(text) ? Number(text) !== 0 : syntaxError(`Cannot convert to boolean: ${text}`);
	}
}

/** Options that a named collection gives; the messages about wrong ones are others. */
export class CollectionOptions extends Options {
	constructor(collection: NamedCollection) {
		super(
			"",
			[...collection.entries].map(([name, { value }]) => [name, value]),
		);
	}

	protected override missing(name: string): never {
		throw new DbError("BAD_ARGUMENTS", `No such key \`${name}\``);
	}

	#read<Value>(type: string, name: string, read: () => Value): Value {
		try {
			return read();
		} catch (error) {
			throw error instanceof SystemError ? new DbError("BAD_ARGUMENTS", `Cannot extract ${type} from ${name}`) : error;
		}
	}

	override number(name: string, other?: number): number {
		return this.#read("UInt64", name, () => super.number(name, other));
	}

	override flag(name: string, other: boolean): boolean {
		return this.#read("Bool", name, () => super.flag(name, other));
	}
}
