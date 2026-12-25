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
/** The other parser has no limit; this one keeps the stack from running out where the values are used. */
const maxDepthTolerant = 4000;

/** A string whose bytes are kept without its escapes. */
const decodedFlag = 16;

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
 *
 * Proton has two parsers: a strict one, and a tolerant one that is used with `allow_simdjson = 0` and in a few other places. The tolerant one does not
 * check for UTF-8, turns integers that are too large into doubles, and rounds some doubles wrongly.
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
	#bytes: Uint8Array = new Uint8Array(0);
	#at = 0;
	#end = 0;
	#count = 0;
	#tolerant = false;
	/** What is wrong with a text that is not valid, in the words of the tolerant parser. */
	problem = "";

	/** Reads one JSON value that is all there is. False if it is not valid. */
	parse(bytes: Uint8Array, start = 0, end: number = bytes.length, tolerant = false): boolean {
		this.clear(bytes, tolerant);
		return this.#read(start, end);
	}

	/** Forgets all values, for {@link add} with these bytes. */
	clear(bytes: Uint8Array, tolerant = false): void {
		this.#bytes = bytes;
		this.#tolerant = tolerant;
		this.#count = 0;
		if (this.#bigs.size > 0) this.#bigs.clear();
		this.#decoded.clear();
	}

	/** Reads one more text besides those that are there. Gives the number of its value, or -1 if it is not valid. */
	add(start: number, end: number): number {
		const root = this.#count;
		if (this.#read(start, end)) return root;
		this.#count = root;
		for (const index of this.#bigs.keys()) if (index >= root) this.#bigs.delete(index);
		return -1;
	}

	/** How many values there are. */
	get count(): number {
		return this.#count;
	}

	/** Where the texts are that were read. Who keeps the values for longer can take them away meanwhile. */
	set bytesOfTexts(bytes: Uint8Array) {
		this.#bytes = bytes;
	}

	#read(start: number, end: number): boolean {
		const bytes = this.#bytes;
		this.#at = end - start >= 3 && bytes[start] === 0xef && bytes[start + 1] === 0xbb && bytes[start + 2] === 0xbf ? start + 3 : start;
		this.#end = end;
		this.#skip();
		if (this.#at === end) return this.#fail("The document is empty.");
		if (!this.#value()) return false;
		this.#skip();
		return this.#at === end || this.#fail("The document root must not be followed by other values.");
	}

	#fail(problem: string): false {
		this.problem = problem;
		return false;
	}

	kind(index: number): JsonKind {
		return (this.#kinds[index]! & 15) as JsonKind;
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
		return { bytes: this.#holder(index), start: this.#starts[index]!, end: this.#ends[index]! };
	}

	string(index: number): string {
		return bytesToString(this.#holder(index), this.#starts[index]!, this.#ends[index]!);
	}

	#holder(index: number): Uint8Array {
		return this.#kinds[index]! & decodedFlag ? this.#decoded.bytes : this.#bytes;
	}

	/** The number of the first value with this name in an object, or -1. */
	find(index: number, name: Uint8Array, start = 0, end: number = name.length): number {
		const length = end - start;
		for (let i = index + 1, stop = this.next(index); i < stop; i = this.next(i + 1)) {
			const from = this.#starts[i]!;
			if (this.#ends[i]! - from !== length) continue;
			const bytes = this.#holder(i);
			let same = 0;
			while (same < length && bytes[from + same] === name[start + same]) same++;
			if (same === length) return i + 1;
		}
		return -1;
	}

	/** The number of the element at `position` of an array. */
	element(index: number, position: number): number {
		let found = index + 1;
		while (position-- > 0) found = this.next(found);
		return found;
	}

	/** The number of the name at `position` of an object; its value comes right behind it. */
	member(index: number, position: number): number {
		let found = index + 1;
		while (position-- > 0) found = this.next(found + 1);
		return found;
	}

	/** How many elements an array has, or members an object. */
	size(index: number): number {
		return this.#starts[index]!;
	}

	/** The number of the value that comes behind one and all that is in it. */
	next(index: number): number {
		return this.kind(index) >= JsonKind.array ? this.#ends[index]! : index + 1;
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

	/** Reads a value and all that is in it, without calling itself, so that the depth of a text does not fill the stack. */
	#value(): boolean {
		const bytes = this.#bytes;
		const most = this.#tolerant ? maxDepthTolerant : maxDepth;
		/** The list that the next value belongs to. Until it is complete, `#starts` counts its values and `#ends` has the list around it. */
		let list = 0;
		let depth = 0;
		for (;;) {
			this.#skip();
			if (this.#at >= this.#end) return this.#fail("Invalid value.");
			const first = bytes[this.#at]!;
			if (first === 91 || first === 123) {
				if (depth >= most) return this.#fail("Terminate parsing due to Handler error.");
				const index = this.#add(first === 91 ? JsonKind.array : JsonKind.object);
				this.#starts[index] = 0;
				this.#at++;
				this.#skip();
				// The closing brackets come two places behind the opening ones.
				if (this.#at < this.#end && bytes[this.#at] === first + 2) {
					this.#at++;
					this.#ends[index] = this.#count;
				} else {
					this.#ends[index] = list;
					list = index;
					depth++;
					if (first === 123 && !this.#name()) return false;
					continue;
				}
			} else if (!this.#scalar(first)) return false;
			for (;;) {
				if (depth === 0) return true;
				this.#starts[list]!++;
				const isArray = this.#kinds[list] === JsonKind.array;
				this.#skip();
				const byte = this.#at < this.#end ? bytes[this.#at++] : undefined;
				if (byte === 44) {
					if (!isArray && !this.#name()) return false;
					break;
				}
				if (byte !== (isArray ? 93 : 125)) {
					return this.#fail(isArray ? "Missing a comma or ']' after an array element." : "Missing a comma or '}' after an object member.");
				}
				const around = this.#ends[list]!;
				this.#ends[list] = this.#count;
				list = around;
				depth--;
			}
		}
	}

	#scalar(first: number): boolean {
		switch (first) {
			case 34:
				return this.#string();
			case 110:
				return this.#word("null", JsonKind.null);
			case 116:
				return this.#word("true", JsonKind.true);
			case 102:
				return this.#word("false", JsonKind.false);
			default:
				return this.#tolerant ? this.#tolerantNumber() : this.#number();
		}
	}

	/** The name of a member and the colon behind it. */
	#name(): boolean {
		this.#skip();
		if (this.#at >= this.#end || this.#bytes[this.#at] !== 34) return this.#fail("Missing a name for object member.");
		if (!this.#string()) return false;
		this.#skip();
		return (this.#at < this.#end && this.#bytes[this.#at++] === 58) || this.#fail("Missing a colon after a name of object member.");
	}

	#word(text: string, kind: JsonKind): boolean {
		const start = this.#at;
		const invalid = "Invalid value.";
		if (start + text.length > this.#end) return this.#fail(invalid);
		for (let i = 1; i < text.length; i++) if (this.#bytes[start + i] !== text.charCodeAt(i)) return this.#fail(invalid);
		this.#at = start + text.length;
		this.#add(kind);
		return true;
	}

	/** Tells why a string is broken by the byte that it could not go on with. */
	#stringFails(at: number): false {
		const isOver = at >= this.#end || this.#bytes[at] === 0;
		return this.#fail(isOver ? "Missing a closing quotation mark in string." : "Invalid encoding in string.");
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
		if (at >= end || byte < 32) return this.#stringFails(at);
		const index = this.#add(JsonKind.string);
		if (byte === 34) {
			this.#starts[index] = start;
			this.#ends[index] = at;
			this.#at = at + 1;
			return high < 128 || this.#tolerant || isValidUtf8(bytes, start, at);
		}
		const decoded = this.#decoded;
		const from = decoded.length;
		decoded.append(bytes.subarray(start, at));
		while (at < end) {
			byte = bytes[at++]!;
			if (byte === 34) {
				this.#kinds[index] = JsonKind.string | decodedFlag;
				this.#starts[index] = from;
				this.#ends[index] = decoded.length;
				this.#at = at;
				return this.#tolerant || isValidUtf8(bytes, start, at);
			}
			if (byte < 32) return this.#stringFails(at - 1);
			if (byte !== 92) decoded.u8(byte);
			else {
				const escape = bytes[at++]!;
				if (escape === 117) {
					const code = this.#codePoint(at);
					if (code < 0) return false;
					at += code > 0xffff ? 10 : 4;
					writeCodePoint(decoded, code);
				} else if (escapes[escape] === 0 || at > end) return this.#fail("Invalid escape character in string.");
				else decoded.u8(escapes[escape]!);
			}
		}
		return this.#stringFails(at);
	}

	#hex(at: number): number {
		let value = 0;
		for (let i = 0; i < 4; i++) {
			const digit = at + i < this.#end ? hexValue(this.#bytes[at + i]) : -1;
			if (digit < 0) {
				this.problem = "Incorrect hex digit after \\u escape in string.";
				return -1;
			}
			value = value * 16 + digit;
		}
		return value;
	}

	/** The character of `\uXXXX`, or of two of them; -1 if half of a pair is missing. */
	#codePoint(at: number): number {
		const code = this.#hex(at);
		if (code < 0xd800 || code > 0xdfff) return code;
		if (code < 0xdc00 && this.#bytes[at + 4] === 92 && this.#bytes[at + 5] === 117) {
			const low = this.#hex(at + 6);
			if (low < 0) return -1;
			if (low >= 0xdc00 && low <= 0xdfff) return 0x10000 + ((code - 0xd800) << 10) + (low - 0xdc00);
		}
		this.problem = "The surrogate pair in string is invalid.";
		return -1;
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
		if (!isWhole) return this.#addDouble(Number(text));
		if (digits > 20) return false;
		const big = BigInt(text);
		const fitsSigned = BigInt.asIntN(64, big) === big;
		if (!fitsSigned && (negative || BigInt.asUintN(64, big) !== big)) return false;
		return this.#addBig(fitsSigned ? JsonKind.int : JsonKind.uint, big);
	}

	#addDouble(value: number): boolean {
		if (!Number.isFinite(value)) return this.#fail("Number too big to be stored in double.");
		this.#numbers[this.#add(JsonKind.double)] = value;
		return true;
	}

	#addBig(kind: JsonKind, value: bigint): true {
		const index = this.#add(kind);
		this.#numbers[index] = Number(value);
		if (!Number.isSafeInteger(this.#numbers[index])) this.#bigs.set(index, value);
		return true;
	}

	/** Numbers of the tolerant parser: the digits are collected in a double, which is then multiplied with a power of ten. */
	#tolerantNumber(): boolean {
		const bytes = this.#bytes;
		const end = this.#end;
		const start = this.#at;
		const negative = bytes[start] === 45;
		const first = negative ? start + 1 : start;
		let at = first;
		const hasDigit = (): boolean => at < end && isDigit(bytes[at]);
		if (!hasDigit()) return this.#fail("Invalid value.");
		let value = 0;
		if (bytes[at] === 48) at++;
		else {
			while (hasDigit() && at < first + 15) value = value * 10 + bytes[at++]! - 48;
		}
		/** Digits behind the first one, zeros in front of a fraction aside. */
		let digits = at - first - 1;
		let isDouble = false;
		let exact: bigint | undefined;
		if (hasDigit() && bytes[first] !== 48) {
			exact = BigInt(value);
			const most = negative ? 1n << 63n : (1n << 64n) - 1n;
			while (hasDigit()) {
				const longer: bigint = exact * 10n + BigInt(bytes[at]! - 48);
				if (longer > most) {
					isDouble = true;
					break;
				}
				exact = longer;
				at++;
				digits++;
			}
			value = Number(exact);
			while (hasDigit()) value = value * 10 + (bytes[at++]! - 48);
		}
		let shift = 0;
		if (at < end && bytes[at] === 46) {
			at++;
			if (!hasDigit()) return this.#fail("Miss fraction part in number.");
			if (!isDouble) {
				while (value <= Number.MAX_SAFE_INTEGER && hasDigit()) {
					const digit = bytes[at++]! - 48;
					const longer = value * 10 + digit;
					value = longer <= Number.MAX_SAFE_INTEGER ? longer : Number(BigInt(value) * 10n + BigInt(digit));
					shift--;
					if (value !== 0) digits++;
				}
				isDouble = true;
			}
			while (hasDigit()) {
				if (digits < 17) {
					value = value * 10 + (bytes[at]! - 48);
					shift--;
					if (value > 0) digits++;
				}
				at++;
			}
		}
		if (at < end && (bytes[at]! | 32) === 101) {
			at++;
			isDouble = true;
			const negativePower = bytes[at] === 45;
			if (at < end && (negativePower || bytes[at] === 43)) at++;
			if (!hasDigit()) return this.#fail("Miss exponent in number.");
			let power = 0;
			while (hasDigit()) {
				power = Math.min(power * 10 + bytes[at++]! - 48, 1e9);
				if (!negativePower && power > 308 - shift && power > 9) return this.#fail("Number too big to be stored in double.");
			}
			shift += negativePower ? -power : power;
		}
		this.#at = at;
		if (isDouble) {
			value = shift < -308 ? scale(scale(value, -308), shift + 308) : scale(value, shift);
			return this.#addDouble(negative ? -value : value);
		}
		const kind = negative && value !== 0 ? JsonKind.int : JsonKind.uint;
		if (exact !== undefined) return this.#addBig(kind, negative ? -exact : exact);
		this.#numbers[this.#add(kind)] = negative && value !== 0 ? -value : value;
		return true;
	}
}

const powersOfTen = Float64Array.from({ length: 309 }, (_, power) => Number(`1e${power}`));

function scale(value: number, power: number): number {
	if (power < -308) return 0;
	return power >= 0 ? value * powersOfTen[power]! : value / powersOfTen[-power]!;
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
