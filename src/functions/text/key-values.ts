/** Pairs such as `name: "value"` in texts: `extract_key_value_pairs`, also with escape sequences. */
import { ColumnMap, StringBuilder } from "../../columns/index.ts";
import { DbError } from "../../common/errors.ts";
import { isStringOrFixedString, MapType, types } from "../../types/index.ts";
import { register } from "../core/define.ts";
import type { Argument, FunctionDefinition } from "../function.ts";
import { hexValues } from "./binary.ts";
import { constantBytes, TextWriter, textsOf } from "./texts.ts";

const BACKSLASH = 0x5c;
const mostPairDelimiters = 8;

/** Kinds of bytes, as flags. */
const kind = { plain: 0, quote: 1, keyValueDelimiter: 2, pairDelimiter: 4, escape: 8 } as const;

function classify(delimiter: number, pairDelimiters: Uint8Array, quote: number, escapes: boolean): Uint8Array {
	const refuse = (message: string) => new DbError("BAD_ARGUMENTS", `Invalid arguments, ${message}`);
	if (escapes && [delimiter, quote, ...pairDelimiters].includes(BACKSLASH)) throw refuse("\\ is reserved for the escaping character");
	if (delimiter === quote) throw refuse("key_value_delimiter and quoting_character can not be the same");
	if (pairDelimiters.length > mostPairDelimiters) throw refuse(`pair delimiters can contain at most ${mostPairDelimiters} characters`);
	if (pairDelimiters.includes(delimiter)) throw refuse("key_value_delimiter conflicts with pair delimiters");
	if (pairDelimiters.includes(quote)) throw refuse("quoting_character conflicts with pair delimiters");
	const kinds = new Uint8Array(256);
	kinds[quote] = kind.quote;
	kinds[delimiter] = kind.keyValueDelimiter;
	for (const byte of pairDelimiters) kinds[byte] = kind.pairDelimiter;
	if (escapes) kinds[BACKSLASH] = kind.escape;
	return kinds;
}

/** What escape sequences of one letter stand for. */
const escaped = new Map(Array.from("abefnrtv0", (letter, i) => [letter.charCodeAt(0), "\x07\b\x1b\f\n\r\t\v\0".charCodeAt(i)]));
/** Characters that lose the backslash before them. */
const losesBackslash = new Set(Array.from("\\'\"`/=", (letter) => letter.charCodeAt(0)));

/** Reads the pairs of one text after the other. */
class PairReader {
	readonly #kinds: Uint8Array;
	readonly #chars: Uint8Array;
	#at = 0;
	#end = 0;
	readonly #key = new TextWriter(0, 64);
	readonly #value = new TextWriter(0, 64);

	constructor(kinds: Uint8Array, chars: Uint8Array) {
		this.#kinds = kinds;
		this.#chars = chars;
	}

	/** Adds the pairs in `chars[start, end)` to the columns. */
	read(start: number, end: number, keys: StringBuilder, values: StringBuilder, most: number): void {
		this.#at = start;
		this.#end = end;
		for (let count = 1; this.#at < end; ) {
			if (!this.#readKey() || !this.#readValue()) continue;
			if (count++ > most) throw new DbError("LIMIT_EXCEEDED", `Number of pairs produced exceeded the limit of ${most}`);
			keys.appendBytes(this.#key.chars, 0, this.#key.length);
			values.appendBytes(this.#value.chars, 0, this.#value.length);
		}
	}

	/** True if there was a key and a delimiter behind it. If not, the search goes on where it has stopped. */
	#readKey(): boolean {
		const noKey = kind.keyValueDelimiter | kind.pairDelimiter | kind.escape;
		while (this.#at < this.#end && (this.#kinds[this.#chars[this.#at]!]! & noKey) !== 0) this.#at++;
		const found = this.#readUntil(this.#key, kind.quote | kind.keyValueDelimiter | kind.pairDelimiter);
		if (found !== kind.quote) return found === kind.keyValueDelimiter;
		if (this.#readUntil(this.#key, kind.quote) !== kind.quote || this.#key.length === 0) return false;
		if (this.#at === this.#end || this.#kinds[this.#chars[this.#at]!] !== kind.keyValueDelimiter) return false;
		this.#at++;
		return true;
	}

	/** True if there was a value, which may be empty. */
	#readValue(): boolean {
		const first = this.#at < this.#end ? this.#kinds[this.#chars[this.#at]!] : kind.plain;
		if (first === kind.quote) {
			this.#at++;
			return this.#readUntil(this.#value, kind.quote) === kind.quote;
		}
		if (first === kind.escape) return false;
		this.#readUntil(this.#value, kind.pairDelimiter, true);
		return true;
	}

	/**
	 * Reads until a byte of the wanted kinds and steps over it. Gives its kind, or `plain` at the end of the text and behind a broken escape
	 * sequence. A value goes on to the end of the text, and a quote inside of it takes away what is before, back to the last escape sequence.
	 */
	#readUntil(target: TextWriter, wanted: number, isValue = false): number {
		const chars = this.#chars;
		const kinds = this.#kinds;
		target.length = 0;
		let from = this.#at;
		for (let at = from; at < this.#end; at++) {
			const found = kinds[chars[at]!]!;
			if (isValue && found === kind.quote) from = at + 1;
			if ((found & (wanted | kind.escape)) === 0) continue;
			target.add(chars, from, at);
			this.#at = at + 1;
			if (found !== kind.escape) return found;
			if (!this.#readEscaped(target)) return kind.plain;
			from = this.#at;
			at = from - 1;
		}
		if (isValue) target.add(chars, from, this.#end);
		this.#at = this.#end;
		return kind.plain;
	}

	/** Reads what follows a backslash. */
	#readEscaped(target: TextWriter): boolean {
		if (this.#at === this.#end) return false;
		const byte = this.#chars[this.#at++]!;
		if (byte === 0x78) {
			if (this.#at + 2 > this.#end) {
				this.#at = this.#end;
				return false;
			}
			target.addByte(hexValues[this.#chars[this.#at]!]! * 16 + hexValues[this.#chars[this.#at + 1]!]!);
			this.#at += 2;
		} else if (byte !== 0x4e) {
			const meant = escaped.get(byte) ?? byte;
			if (meant >= 32 && !losesBackslash.has(meant)) target.addByte(BACKSLASH);
			target.addByte(meant);
		}
		return true;
	}
}

function pairsFunction(name: string, escapes: boolean, aliases: readonly string[] = []): FunctionDefinition {
	const names = ["data_column", "key_value_delimiter", "pair_delimiters", "quoting_character"];
	return {
		name,
		aliases,
		ownConstants: true,
		constantArguments: [1, 2, 3, 4],
		returnType: () => new MapType(types.string, types.string),
		execute(args, _resultType, rows, { settings }) {
			if (args.length === 0 || args.length > names.length) {
				throw new DbError(
					"NUMBER_OF_ARGUMENTS_DOESNT_MATCH",
					`Function extractKeyValuePairs requires at least 1 argument and at most ${names.length}. ${args.length} was provided`,
				);
			}
			const bytesOf = (position: number): Uint8Array | undefined => {
				const argument: Argument | undefined = args[position];
				if (!argument) return undefined;
				if (!isStringOrFixedString(argument.type)) {
					const message = `Illegal type ${argument.type.name} of argument ${names[position]}. Must be String.`;
					throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", message);
				}
				return position === 0 ? undefined : constantBytes(argument);
			};
			const byteOf = (position: number): number | undefined => {
				const bytes = bytesOf(position);
				if (bytes && bytes.length > 1) {
					throw new DbError("BAD_ARGUMENTS", "Control character argument must either be empty or contain exactly 1 character");
				}
				return bytes?.[0];
			};
			bytesOf(0);
			const delimiter = byteOf(1) ?? 0x3a;
			const given = bytesOf(2);
			const pairDelimiters = given && given.length > 0 ? given : Uint8Array.of(0x20, 0x2c, 0x3b);
			const kinds = classify(delimiter, pairDelimiters, byteOf(3) ?? 0x22, escapes);
			const most = settings.number("extract_key_value_pairs_max_pairs_per_row") || Number.POSITIVE_INFINITY;

			const { chars, offsets, step } = textsOf(args[0]!.column);
			const reader = new PairReader(kinds, chars);
			const keys = new StringBuilder(rows);
			const values = new StringBuilder(rows);
			const ends = new Uint32Array(rows + 1);
			for (let row = 0; row < rows; row++) {
				reader.read(offsets[row * step]!, offsets[row * step + 1]!, keys, values, most);
				ends[row + 1] = keys.size;
			}
			return ColumnMap.from(ends, keys.finish(), values.finish());
		},
	};
}

register(
	pairsFunction("extract_key_value_pairs", false, ["str_to_map", "map_from_string"]),
	pairsFunction("extract_key_value_pairs_with_escaping", true),
);
