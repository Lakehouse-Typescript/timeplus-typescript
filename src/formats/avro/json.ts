import type { ByteString } from "../../common/bstr.ts";
import { avroError } from "./errors.ts";

/** Reads JSON as the library for Avro does, which has its own errors and allows a little more than JSON. */

export type Entity = { readonly line: number } & (
	| { readonly kind: "null" }
	| { readonly kind: "bool"; readonly value: boolean }
	| { readonly kind: "long"; readonly value: bigint }
	| { readonly kind: "double"; readonly value: number }
	/** The text as it stands in the source, with its escapes. */
	| { readonly kind: "string"; readonly raw: ByteString }
	| { readonly kind: "array"; readonly items: readonly Entity[] }
	| { readonly kind: "object"; readonly fields: ReadonlyMap<ByteString, Entity> }
);

const digitsOfHex = "0123456789abcdef";
const hex = (code: number): string => digitsOfHex[(code >> 4) & 15]! + digitsOfHex[code & 15]!;
const isDigit = (code: number): boolean => code >= 48 && code <= 57;
const isLetter = (code: number): boolean => (code | 32) >= 97 && (code | 32) <= 122;
const isHex = (code: number): boolean => isDigit(code) || ((code | 32) >= 97 && (code | 32) <= 102);
const isSpace = (code: number): boolean => code === 32 || (code >= 9 && code <= 13);
const escapes: Readonly<Record<string, string>> = { b: "\b", f: "\f", n: "\n", r: "\r", t: "\t" };

const unexpected = (code: number): Error => avroError(`Unexpected character in json ${hex(code)}`);

/** Replaces the escapes of a text; each has to be one byte in the text of `bytes`. */
export function unescapeText(raw: ByteString, isBinary = false): ByteString {
	if (!raw.includes("\\")) return raw;
	return raw.replace(/\\(?:[uU](....)|(.))/gs, (_, code: string | undefined, letter: string) => {
		if (code === undefined) return escapes[letter] ?? letter;
		const n = Number.parseInt(code, 16);
		if (isBinary) {
			if (n > 0xff) throw avroError(`Invalid byte for binary: u${code}`);
			return String.fromCharCode(n);
		}
		if (n < 0x80) return String.fromCharCode(n);
		if (n < 0x800) return String.fromCharCode((n >> 6) | 0xc0, (n & 0x3f) | 0x80);
		return String.fromCharCode((n >> 12) | 0xe0, ((n >> 6) & 0x3f) | 0x80, (n & 0x3f) | 0x80);
	});
}

type State = "value" | "array" | "arrayNext" | "object" | "objectNext" | "key";

class Parser {
	readonly #text: ByteString;
	#at = 0;
	#line = 1;
	#state: State = "value";
	readonly #outer: State[] = [];

	constructor(text: ByteString) {
		this.#text = text;
	}

	#code(): number {
		if (this.#at >= this.#text.length) throw avroError("EOF reached");
		return this.#text.charCodeAt(this.#at++);
	}

	#next(): number {
		for (;;) {
			const code = this.#code();
			if (!isSpace(code)) return code;
			if (code === 10) this.#line++;
		}
	}

	#open(state: State): void {
		this.#outer.push(this.#state);
		this.#state = state;
	}

	#close(): void {
		this.#state = this.#outer.pop()!;
	}

	/** Reads a value, or gives nothing if a list or an object ends. */
	read(): Entity | undefined {
		let code = this.#next();
		const state = this.#state;
		if (code === 93) {
			if (state !== "array" && state !== "arrayNext") throw unexpected(code);
			this.#close();
			return undefined;
		}
		if (code === 125) {
			if (state !== "object" && state !== "objectNext") throw unexpected(code);
			this.#close();
			return undefined;
		}
		if (code === 44) {
			if (state !== "objectNext" && state !== "arrayNext") throw unexpected(code);
			if (state === "objectNext") this.#state = "object";
			code = this.#next();
		} else if (code === 58) {
			if (state !== "key") throw unexpected(code);
			this.#state = "objectNext";
			code = this.#next();
		}
		if (this.#state === "object") {
			if (code !== 34) throw unexpected(code);
			this.#state = "key";
		} else if (this.#state === "array") this.#state = "arrayNext";
		const line = this.#line;
		switch (code) {
			case 91: {
				this.#open("array");
				const items: Entity[] = [];
				for (let item = this.read(); item; item = this.read()) items.push(item);
				return { kind: "array", items, line };
			}
			case 123: {
				this.#open("object");
				const fields = new Map<ByteString, Entity>();
				for (let key = this.read(); key; key = this.read()) {
					const name = unescapeText((key as Extract<Entity, { kind: "string" }>).raw);
					const value = this.read();
					if (value && !fields.has(name)) fields.set(name, value);
				}
				return { kind: "object", fields, line };
			}
			case 34:
				return { kind: "string", raw: this.#string(), line };
			case 116:
				this.#literal("rue");
				return { kind: "bool", value: true, line };
			case 102:
				this.#literal("alse");
				return { kind: "bool", value: false, line };
			case 110:
				this.#literal("ull");
				return { kind: "null", line };
			default:
				if (isDigit(code) || code === 45) return { ...this.#number(), line };
				throw unexpected(code);
		}
	}

	#literal(rest: string): void {
		for (let i = 0; i < rest.length; i++) {
			if (this.#at + rest.length > this.#text.length) throw avroError("EOF reached");
			const code = this.#text.charCodeAt(this.#at + i);
			if (code !== rest.charCodeAt(i)) throw unexpected(code);
		}
		this.#at += rest.length;
		const next = this.#text.charCodeAt(this.#at);
		if (isDigit(next) || isLetter(next)) throw unexpected(next);
	}

	#string(): ByteString {
		const start = this.#at;
		for (;;) {
			const code = this.#code();
			if (code === 34) return this.#text.slice(start, this.#at - 1);
			if (code !== 92) continue;
			const letter = this.#code();
			if ((letter | 32) === 117) {
				if (this.#at + 4 > this.#text.length) throw avroError("EOF reached");
				for (let i = 0; i < 4; i++) {
					const digit = this.#code();
					if (!isHex(digit)) throw unexpected(digit);
				}
			} else if (!'"\\/bfnrt'.includes(String.fromCharCode(letter))) throw unexpected(letter);
		}
	}

	#number(): { kind: "long"; value: bigint } | { kind: "double"; value: number } {
		const start = --this.#at;
		const rest = this.#text.slice(start, start + 400);
		const [found] = /^-?(?:0|[1-9]\d*)?(?:(?<=\d)\.\d*)?(?:(?<=\d)[eE][+-]?\d*)?/.exec(rest)!;
		this.#at += found.length;
		if (!/\d$/.test(found)) {
			if (this.#at >= this.#text.length) throw avroError("Unexpected EOF");
			throw unexpected(this.#text.charCodeAt(this.#at));
		}
		if (/[.eE]/.test(found)) return { kind: "double", value: Number(found) };
		const value = BigInt(found);
		const most = 2n ** 63n;
		return { kind: "long", value: value >= most ? most - 1n : value < -most ? -most : value };
	}
}

export function parseJson(text: ByteString): Entity {
	return new Parser(text).read()!;
}

/** Writes a value without white space, for error texts. */
export function showEntity(entity: Entity): ByteString {
	switch (entity.kind) {
		case "null":
			return "null";
		case "bool":
		case "long":
			return String(entity.value);
		case "double":
			return showNumber(entity.value, 6);
		case "string":
			return quoteText(unescapeText(entity.raw));
		case "array":
			return `[${entity.items.map(showEntity).join(",")}]`;
		case "object":
			return `{${[...entity.fields]
				.sort(([a], [b]) => (a < b ? -1 : 1))
				.map(([name, value]) => `${quoteText(name)}:${showEntity(value)}`)
				.join(",")}}`;
	}
}

const quoteText = (text: ByteString): ByteString =>
	`"${text.replace(/[\\"/\b\f\n\r\t]/g, (letter) => {
		const index = "\b\f\n\r\t".indexOf(letter);
		return `\\${index < 0 ? letter : "bfnrt"[index]}`;
	})}"`;

/** A number as streams of C++ write it, with so many digits. */
export function showNumber(value: number, digits: number): string {
	if (!Number.isFinite(value)) return Number.isNaN(value) ? "nan" : value < 0 ? "-inf" : "inf";
	if (value === 0) return Object.is(value, -0) ? "-0" : "0";
	const [mantissa, power] = value.toExponential(digits - 1).split("e") as [string, string];
	const exponent = Number(power);
	const shorten = (text: string): string => (text.includes(".") ? text.replace(/\.?0+$/, "") : text);
	if (exponent >= -4 && exponent < digits) return shorten(value.toFixed(digits - 1 - exponent));
	return `${shorten(mantissa)}e${exponent < 0 ? "-" : "+"}${String(Math.abs(exponent)).padStart(2, "0")}`;
}
