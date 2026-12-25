import { bytesToString } from "../common/bstr.ts";
import { ByteWriter } from "../common/bytes.ts";
import { findInvalidUtf8 } from "../common/utf8.ts";
import type { PieceOfBytes } from "./read-text.ts";

/** Kinds of JSON values. Numbers are told apart as Proton's parser does it. */
export const JsonKind = {
	null: 0,
	false: 1,
	true: 2,
	/** A whole number that fits 64 bits with a sign. */
	int: 3,
	/** A whole number that only fits 64 bits without a sign. */
	uint: 4,
	double: 5,
	string: 6,
	array: 7,
	object: 8,
} as const;
export type JsonKind = (typeof JsonKind)[keyof typeof JsonKind];

const maxDepth = 1024;

/** Meanings of the characters behind a backslash. */
const escapes = new Uint8Array(256);
for (const [char, byte] of Object.entries({ '"': 34, "\\": 92, "/": 47, b: 8, f: 12, n: 10, r: 13, t: 9 }))
	escapes[char.charCodeAt(0)] = byte;

const isSpace = (byte: number): boolean => byte === 32 || byte === 10 || byte === 13 || byte === 9;
const isDigit = (byte: number | undefined): boolean => byte !== undefined && byte >= 48 && byte <= 57;
/** What can stand behind a number or a word. */
const isEnd = (byte: number | undefined): boolean =>
	byte === undefined || byte === 44 || byte === 93 || byte === 125 || byte === 58 || byte === 91 || byte === 123 || isSpace(byte);

function hexValue(byte: number | undefined): number {
	if (byte === undefined) return -1;
	if (byte >= 48 && byte <= 57) return byte - 48;
	const letter = byte | 32;
	return letter >= 97 && letter <= 102 ? letter - 87 : -1;
}

/**
 * A JSON text as a list of its values, each one before those inside of it. A value is known by its number in the list, 0 is the whole. The members
 * of an object are pairs of a string and a value. The memory is used again for the next text.
 */
export class JsonDocument {
	#kinds = new Uint8Array(256);
	/** Where a string starts and ends, or the count of what an array or object has and the number of the value behind it. */
	#starts = new Uint32Array(256);
	#ends = new Uint32Array(256);
	#numbers = new Float64Array(256);
	/** Numbers that a double does not hold. */
	readonly #bigs = new Map<number, bigint>();
	/** Strings with escapes, whose places are counted from {@link #size} on. */
	readonly #decoded = new ByteWriter(256);
	readonly #isDecoded = new Set<number>();
	#bytes: Uint8Array = new Uint8Array(0);
	#at = 0;
	#end = 0;
	#count = 0;

	/** Reads one JSON value that is all there is. False if it is not valid. */
	parse(bytes: Uint8Array, start = 0, end: number = bytes.length): boolean {
		this.#bytes = bytes;
		this.#at = start;
		this.#end = end;
		this.#count = 0;
		if (this.#bigs.size > 0) this.#bigs.clear();
		if (this.#isDecoded.size > 0) this.#isDecoded.clear();
		this.#decoded.clear();
		if (!this.#value(0)) return false;
		this.#skip();
		return this.#at === end;
	}

	kind(index: number): JsonKind {
		return this.#kinds[index] as JsonKind;
	}

	isNumber(index: number): boolean {
		const kind = this.#kinds[index]!;
		return kind >= JsonKind.int && kind <= JsonKind.double;
	}

	/** The value of a number, rounded if it is a large integer. */
	number(index: number): number {
		return this.#numbers[index]!;
	}

	/** The value of an integer, as a bigint if a double cannot hold it. */
	integer(index: number): number | bigint {
		return this.#bigs.get(index) ?? this.#numbers[index]!;
	}

	/** The bytes of a string without its escapes. */
	bytes(index: number): PieceOfBytes {
		const bytes = this.#isDecoded.has(index) ? this.#decoded.bytes : this.#bytes;
		return { bytes, start: this.#starts[index]!, end: this.#ends[index]! };
	}

	string(index: number): string {
		const bytes = this.#isDecoded.has(index) ? this.#decoded.bytes : this.#bytes;
		return bytesToString(bytes, this.#starts[index]!, this.#ends[index]!);
	}

	/** How many elements an array has, or members an object. */
	size(index: number): number {
		return this.#starts[index]!;
	}

	/** The number of the value that comes behind one and all that is in it. */
	next(index: number): number {
		return this.#kinds[index]! >= JsonKind.array ? this.#ends[index]! : index + 1;
	}

	/** The numbers of the elements of an array. */
	elements(index: number): number[] {
		const found: number[] = [];
		for (let i = index + 1, end = this.next(index); i < end; i = this.next(i)) found.push(i);
		return found;
	}

	/** The names of the members of an object and the numbers of their values. */
	members(index: number): [name: string, index: number][] {
		const found: [string, number][] = [];
		for (let i = index + 1, end = this.next(index); i < end; i = this.next(i + 1)) found.push([this.string(i), i + 1]);
		return found;
	}

	#add(kind: JsonKind): number {
		if (this.#count === this.#kinds.length) this.#grow();
		this.#kinds[this.#count] = kind;
		return this.#count++;
	}

	#grow(): void {
		const size = this.#kinds.length * 2;
		const kinds = new Uint8Array(size);
		kinds.set(this.#kinds);
		this.#kinds = kinds;
		const starts = new Uint32Array(size);
		starts.set(this.#starts);
		this.#starts = starts;
		const ends = new Uint32Array(size);
		ends.set(this.#ends);
		this.#ends = ends;
		const numbers = new Float64Array(size);
		numbers.set(this.#numbers);
		this.#numbers = numbers;
	}

	#skip(): void {
		while (this.#at < this.#end && isSpace(this.#bytes[this.#at]!)) this.#at++;
	}

	#value(depth: number): boolean {
		this.#skip();
		if (this.#at >= this.#end) return false;
		const byte = this.#bytes[this.#at]!;
		switch (byte) {
			case 34:
				return this.#string();
			case 91:
				return this.#list(JsonKind.array, 93, depth);
			case 123:
				return this.#list(JsonKind.object, 125, depth);
			case 110:
				return this.#word("null", JsonKind.null);
			case 116:
				return this.#word("true", JsonKind.true);
			case 102:
				return this.#word("false", JsonKind.false);
			default:
				return this.#number();
		}
	}

	#word(text: string, kind: JsonKind): boolean {
		const start = this.#at;
		if (start + text.length > this.#end) return false;
		for (let i = 1; i < text.length; i++) if (this.#bytes[start + i] !== text.charCodeAt(i)) return false;
		this.#at = start + text.length;
		this.#add(kind);
		return this.#at === this.#end || isEnd(this.#bytes[this.#at]);
	}

	#list(kind: JsonKind, close: number, depth: number): boolean {
		if (depth >= maxDepth) return false;
		const index = this.#add(kind);
		const bytes = this.#bytes;
		this.#at++;
		let count = 0;
		this.#skip();
		if (this.#at < this.#end && bytes[this.#at] === close) this.#at++;
		else {
			for (;;) {
				if (kind === JsonKind.object) {
					this.#skip();
					if (this.#at >= this.#end || bytes[this.#at] !== 34 || !this.#string()) return false;
					this.#skip();
					if (this.#at >= this.#end || bytes[this.#at++] !== 58) return false;
				}
				if (!this.#value(depth + 1)) return false;
				count++;
				this.#skip();
				if (this.#at >= this.#end) return false;
				const byte = bytes[this.#at++];
				if (byte === close) break;
				if (byte !== 44) return false;
			}
		}
		this.#starts[index] = count;
		this.#ends[index] = this.#count;
		return true;
	}

	#string(): boolean {
		const bytes = this.#bytes;
		const end = this.#end;
		const start = this.#at + 1;
		let at = start;
		let high = 0;
		let byte = 0;
		for (; at < end; at++) {
			byte = bytes[at]!;
			if (byte === 34 || byte === 92 || byte < 32) break;
			high |= byte;
		}
		if (at >= end || byte < 32) return false;
		const index = this.#add(JsonKind.string);
		if (byte === 34) {
			this.#starts[index] = start;
			this.#ends[index] = at;
			this.#at = at + 1;
			return high < 128 || isValidUtf8(bytes, start, at);
		}
		const decoded = this.#decoded;
		const from = decoded.length;
		decoded.append(bytes.subarray(start, at));
		while (at < end) {
			byte = bytes[at++]!;
			if (byte === 34) {
				this.#isDecoded.add(index);
				this.#starts[index] = from;
				this.#ends[index] = decoded.length;
				this.#at = at;
				return isValidUtf8(bytes, start, at);
			}
			if (byte < 32) return false;
			if (byte !== 92) decoded.u8(byte);
			else {
				const escape = bytes[at++]!;
				if (escape === 117) {
					const code = this.#codePoint(at);
					if (code < 0) return false;
					at += code > 0xffff ? 10 : 4;
					writeCodePoint(decoded, code);
				} else if (escapes[escape] === 0 || at > end) return false;
				else decoded.u8(escapes[escape]!);
			}
		}
		return false;
	}

	#hex(at: number): number {
		let value = 0;
		for (let i = 0; i < 4; i++) {
			const digit = at + i < this.#end ? hexValue(this.#bytes[at + i]) : -1;
			if (digit < 0) return -1;
			value = value * 16 + digit;
		}
		return value;
	}

	/** The character of `\uXXXX`, or of two of them; -1 if half of a pair is missing. */
	#codePoint(at: number): number {
		const code = this.#hex(at);
		if (code < 0xd800 || code > 0xdfff) return code;
		if (code >= 0xdc00 || this.#bytes[at + 4] !== 92 || this.#bytes[at + 5] !== 117) return -1;
		const low = this.#hex(at + 6);
		return low < 0xdc00 || low > 0xdfff ? -1 : 0x10000 + ((code - 0xd800) << 10) + (low - 0xdc00);
	}

	#number(): boolean {
		const bytes = this.#bytes;
		const end = this.#end;
		const start = this.#at;
		const at = (place: number): number | undefined => (place < end ? bytes[place] : undefined);
		const negative = bytes[start] === 45;
		const first = negative ? start + 1 : start;
		let place = first;
		let value = 0;
		while (place < end && isDigit(bytes[place])) value = value * 10 + bytes[place++]! - 48;
		const digits = place - first;
		if (digits === 0 || (digits > 1 && bytes[first] === 48)) return false;
		let isWhole = true;
		if (at(place) === 46) {
			isWhole = false;
			const point = ++place;
			while (place < end && isDigit(bytes[place])) place++;
			if (place === point) return false;
		}
		if (((at(place) ?? 0) | 32) === 101) {
			isWhole = false;
			place++;
			if (at(place) === 43 || at(place) === 45) place++;
			const exponent = place;
			while (place < end && isDigit(bytes[place])) place++;
			if (place === exponent) return false;
		}
		if (!isEnd(at(place))) return false;
		this.#at = place;
		if (isWhole && digits <= 15) {
			this.#numbers[this.#add(JsonKind.int)] = negative && value !== 0 ? -value : value;
			return true;
		}
		const text = bytesToString(bytes, start, place);
		if (!isWhole) {
			const double = Number(text);
			this.#numbers[this.#add(JsonKind.double)] = double;
			return Number.isFinite(double);
		}
		if (digits > 20) return false;
		const big = BigInt(text);
		const fitsSigned = BigInt.asIntN(64, big) === big;
		if (!fitsSigned && (negative || BigInt.asUintN(64, big) !== big)) return false;
		const index = this.#add(fitsSigned ? JsonKind.int : JsonKind.uint);
		this.#numbers[index] = Number(big);
		if (!Number.isSafeInteger(this.#numbers[index])) this.#bigs.set(index, big);
		return true;
	}
}

function writeCodePoint(output: ByteWriter, code: number): void {
	if (code < 0x80) output.u8(code);
	else if (code < 0x800) {
		output.u8(0xc0 | (code >> 6));
		output.u8(0x80 | (code & 63));
	} else {
		if (code < 0x10000) output.u8(0xe0 | (code >> 12));
		else {
			output.u8(0xf0 | (code >> 18));
			output.u8(0x80 | ((code >> 12) & 63));
		}
		output.u8(0x80 | ((code >> 6) & 63));
		output.u8(0x80 | (code & 63));
	}
}

const isValidUtf8 = (bytes: Uint8Array, start: number, end: number): boolean => findInvalidUtf8(bytes, start, end) < 0;
