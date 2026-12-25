import { stringToBytes } from "../common/bstr.ts";
import { ByteWriter } from "../common/bytes.ts";

/** For each byte the character to write behind a backslash, or 0 if the byte stands for itself. */
function escapes(pairs: Record<string, string>): Uint8Array {
	const table = new Uint8Array(256);
	for (const [char, code] of Object.entries(pairs)) table[char.charCodeAt(0)] = code.charCodeAt(0);
	return table;
}

const control = { "\b": "b", "\f": "f", "\n": "n", "\r": "r", "\t": "t", "\0": "0", "\\": "\\" };
const tsvEscapes = escapes({ ...control, "'": "'" });
const doubleQuoteEscapes = escapes({ ...control, '"': '"' });
const backQuoteEscapes = escapes({ ...control, "`": "`" });
const tskvNameEscapes = escapes({ ...control, "=": "=" });

function writeWithEscapes(output: ByteWriter, table: Uint8Array, bytes: Uint8Array, start: number, end: number): void {
	output.reserve((end - start) * 2);
	const target = output.bytes;
	let at = output.length;
	for (let i = start; i < end; i++) {
		const byte = bytes[i]!;
		const code = table[byte]!;
		if (code !== 0) {
			target[at++] = 92;
			target[at++] = code;
		} else target[at++] = byte;
	}
	output.length = at;
}

/** Text as in TabSeparated. */
export function writeEscaped(output: ByteWriter, bytes: Uint8Array, start = 0, end: number = bytes.length): void {
	writeWithEscapes(output, tsvEscapes, bytes, start, end);
}

/** The name in front of a value in TSKV. */
export function writeTskvName(output: ByteWriter, name: Uint8Array): void {
	writeWithEscapes(output, tskvNameEscapes, name, 0, name.length);
	output.u8(61);
}

/** Text in single quotes as in SQL. */
export function writeQuoted(output: ByteWriter, bytes: Uint8Array, start = 0, end: number = bytes.length): void {
	output.u8(39);
	writeWithEscapes(output, tsvEscapes, bytes, start, end);
	output.u8(39);
}

export function writeDoubleQuoted(output: ByteWriter, bytes: Uint8Array): void {
	output.u8(34);
	writeWithEscapes(output, doubleQuoteEscapes, bytes, 0, bytes.length);
	output.u8(34);
}

export function writeBackQuoted(output: ByteWriter, bytes: Uint8Array): void {
	output.u8(96);
	writeWithEscapes(output, backQuoteEscapes, bytes, 0, bytes.length);
	output.u8(96);
}

export function writeCsvString(output: ByteWriter, bytes: Uint8Array, start = 0, end: number = bytes.length): void {
	output.reserve((end - start) * 2 + 2);
	const target = output.bytes;
	let at = output.length;
	target[at++] = 34;
	for (let i = start; i < end; i++) {
		const byte = bytes[i]!;
		target[at++] = byte;
		if (byte === 34) target[at++] = 34;
	}
	target[at++] = 34;
	output.length = at;
}

/** 1 for `\` and a character, 2 for `\u00XX`, 3 for a slash, 4 for a byte that may start U+2028 or U+2029. */
const jsonKinds = new Uint8Array(256);
jsonKinds.fill(2, 0, 32);
for (const char of '\b\f\n\r\t\\"') jsonKinds[char.charCodeAt(0)] = 1;
jsonKinds[47] = 3;
jsonKinds[0xe2] = 4;
const hexDigits = stringToBytes("0123456789ABCDEF");

export function writeJsonString(output: ByteWriter, bytes: Uint8Array, start: number, end: number, escapeSlashes: boolean): void {
	output.reserve((end - start) * 6 + 2);
	const target = output.bytes;
	let at = output.length;
	target[at++] = 34;
	for (let i = start; i < end; i++) {
		const byte = bytes[i]!;
		const kind = jsonKinds[byte]!;
		if (kind === 0) target[at++] = byte;
		else if (kind === 1) {
			target[at++] = 92;
			target[at++] = byte === 34 ? 34 : tsvEscapes[byte]!;
		} else if (kind === 2) {
			target[at++] = 92;
			target[at++] = 117;
			target[at++] = 48;
			target[at++] = 48;
			target[at++] = 48 + (byte >> 4);
			target[at++] = hexDigits[byte & 15]!;
		} else if (kind === 3) {
			if (escapeSlashes) target[at++] = 92;
			target[at++] = 47;
		} else if (i + 2 < end && bytes[i + 1] === 0x80 && (bytes[i + 2]! === 0xa8 || bytes[i + 2] === 0xa9)) {
			for (const code of [92, 117, 50, 48, 50]) target[at++] = code;
			target[at++] = bytes[i + 2] === 0xa8 ? 56 : 57;
			i += 2;
		} else target[at++] = byte;
	}
	target[at++] = 34;
	output.length = at;
}

/** What a kernel has to know to write texts with escapes. */
export interface EscapeRules {
	/** For each of all bytes the text that takes its place: its length, or 0 if the byte stays, and up to 7 bytes more. */
	readonly table: Uint8Array;
	/** All bytes below this one are looked at. */
	readonly low: number;
	/** Four others, as one number. */
	readonly marks: number;
	/** The longest text for one byte. */
	readonly longest: number;
}

/** Makes the rules from what the functions above write for single bytes, with a quote on both sides. */
function rulesOf(write: (output: ByteWriter, bytes: Uint8Array) => void, low: number, marks: string): EscapeRules {
	const table = new Uint8Array(256 * 8);
	const output = new ByteWriter();
	let longest = 1;
	for (let byte = 0; byte < 256; byte++) {
		output.clear();
		write(output, Uint8Array.of(byte));
		const text = output.view().subarray(1, output.length - 1);
		if (text.length === 1) continue;
		table[8 * byte] = text.length;
		table.set(text, 8 * byte + 1);
		longest = Math.max(longest, text.length);
	}
	const places = Array.from(marks.padEnd(4, marks[0]!), (mark) => mark.charCodeAt(0));
	return { table, low, marks: places.reduce((all, mark, i) => all | (mark << (8 * i)), 0), longest };
}

let known: { escaped: EscapeRules; csv: EscapeRules; json: EscapeRules; jsonWithSlashes: EscapeRules } | undefined;

/** The rules for texts in one of these ways, without the quotes around them. */
export function escapeRules(mode: "escaped" | "csv" | "json", escapesSlashes = false): EscapeRules {
	known ??= {
		escaped: rulesOf(writeQuoted, 14, "'\\"),
		csv: rulesOf(writeCsvString, 0, '"'),
		// The byte is the first one of U+2028 and U+2029.
		json: rulesOf((output, bytes) => writeJsonString(output, bytes, 0, 1, false), 32, '"\\\xe2'),
		jsonWithSlashes: rulesOf((output, bytes) => writeJsonString(output, bytes, 0, 1, true), 32, '"\\\xe2/'),
	};
	return known[mode === "json" && escapesSlashes ? "jsonWithSlashes" : mode];
}

/** Text between tags. */
export function writeXmlText(output: ByteWriter, bytes: Uint8Array, start = 0, end: number = bytes.length): void {
	for (let i = start; i < end; i++) {
		const byte = bytes[i]!;
		if (byte === 60) output.text("&lt;");
		else if (byte === 38) output.text("&amp;");
		else output.u8(byte);
	}
}

/** A name in backquotes if it needs them. */
export function writeIdentifier(output: ByteWriter, name: string): void {
	if (/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(name) && !/^(distinct|all)$/i.test(name)) output.text(name);
	else writeBackQuoted(output, stringToBytes(name));
}

const digits = new Uint8Array(80);
/** The digits of 0 to 99, two for each number. */
const pairs = new Uint8Array(200);
for (let i = 0; i < 100; i++) {
	pairs[2 * i] = 48 + Math.floor(i / 10);
	pairs[2 * i + 1] = 48 + (i % 10);
}

/** Writes the digits of a whole number of up to 2^53 to the end of `digits`; gives where they start. */
function digitsOf(value: number, end: number): number {
	let at = end;
	let large = value;
	while (large > 0xffffffff) {
		const high = Math.floor(large / 1e9);
		at = nineDigits(large - high * 1e9, at);
		large = high;
	}
	// Whole numbers of 32 bits are divided much faster than others.
	let rest = large >>> 0;
	while (rest >= 100) {
		const next = (rest / 100) >>> 0;
		const pair = (rest - next * 100) << 1;
		digits[--at] = pairs[pair + 1]!;
		digits[--at] = pairs[pair]!;
		rest = next;
	}
	if (rest >= 10) {
		digits[--at] = pairs[2 * rest + 1]!;
		digits[--at] = pairs[2 * rest]!;
	} else digits[--at] = 48 + rest;
	return at;
}

/** Writes a number below 10^9 with zeros in front. */
function nineDigits(value: number, end: number): number {
	let at = end;
	let rest = value >>> 0;
	for (let i = 0; i < 4; i++) {
		const next = (rest / 100) >>> 0;
		const pair = (rest - next * 100) << 1;
		digits[--at] = pairs[pair + 1]!;
		digits[--at] = pairs[pair]!;
		rest = next;
	}
	digits[--at] = 48 + rest;
	return at;
}

function writeDigits(output: ByteWriter, start: number, end: number): void {
	const length = end - start;
	output.reserve(length);
	const target = output.bytes;
	const at = output.length;
	for (let i = 0; i < length; i++) target[at + i] = digits[start + i]!;
	output.length = at + length;
}

/** A whole number between -2^53 and 2^53. */
export function writeInteger(output: ByteWriter, value: number): void {
	if (value < 0) {
		output.u8(45);
		value = -value;
	}
	if (value < 10) output.u8(48 + value);
	else writeDigits(output, digitsOf(value, 80), 80);
}

/** Like {@link digitsOf} for an unsigned number of 64 bits in two halves. */
function digitsOfWords(low: number, high: number, end: number): number {
	if (high < 0x200000) return digitsOf(high * 4294967296 + low, end);
	// long division by 10^9 in steps of 16 bits
	const quotientHigh = Math.floor(high / 1e9);
	let rest = (high - quotientHigh * 1e9) * 65536 + (low >>> 16);
	const middle = Math.floor(rest / 1e9);
	rest = (rest - middle * 1e9) * 65536 + (low & 0xffff);
	const quotientLow = Math.floor(rest / 1e9);
	const quotient = quotientHigh * 4294967296 + middle * 65536 + quotientLow;
	return digitsOf(quotient, nineDigits(rest - quotientLow * 1e9, end));
}

/** A 64-bit integer given by its halves. */
export function writeInteger64(output: ByteWriter, lowWord: number, highWord: number, signed: boolean): void {
	let low = lowWord >>> 0;
	let high = highWord >>> 0;
	if (signed && highWord < 0) {
		output.u8(45);
		low = -low >>> 0;
		high = low === 0 ? -high >>> 0 : ~high >>> 0;
	}
	writeDigits(output, digitsOfWords(low, high, 80), 80);
}

export function writeBigInteger(output: ByteWriter, value: bigint): void {
	output.text(value.toString());
}

/** Places the point into the digits `[start, 80)` and leaves zeros at the end out, unless they are wanted. */
function writeScaled(output: ByteWriter, start: number, scale: number, trailingZeros: boolean): void {
	while (80 - start <= scale) digits[--start] = 48;
	const point = 80 - scale;
	writeDigits(output, start, point);
	let end = 80;
	if (!trailingZeros) while (end > point && digits[end - 1] === 48) end--;
	if (end === point) return;
	output.u8(46);
	writeDigits(output, point, end);
}

/** A decimal number with up to 64 bits, given by the halves of its value without the point. */
export function writeDecimal64(output: ByteWriter, lowWord: number, highWord: number, scale: number, trailingZeros: boolean): void {
	let low = lowWord >>> 0;
	let high = highWord >>> 0;
	if (highWord < 0) {
		output.u8(45);
		low = -low >>> 0;
		high = low === 0 ? -high >>> 0 : ~high >>> 0;
	}
	writeScaled(output, digitsOfWords(low, high, 80), scale, trailingZeros);
}

export function writeDecimal(output: ByteWriter, value: bigint, scale: number, trailingZeros: boolean): void {
	if (value < 0n) output.u8(45);
	const text = (value < 0n ? -value : value).toString();
	for (let i = 0; i < text.length; i++) digits[80 - text.length + i] = text.charCodeAt(i);
	writeScaled(output, 80 - text.length, scale, trailingZeros);
}

/** The shortest text that gives the same number of 64 bits when it is read. */
export function float64Text(value: number): string {
	if (value === 0) return Object.is(value, -0) ? "-0" : "0";
	if (!Number.isFinite(value)) return nonFinite(value);
	const text = String(value);
	return Math.abs(value) >= 1e21 ? text.replace("+", "") : text;
}

/** Writes the same text as {@link float64Text} gives. */
export function writeFloat64(output: ByteWriter, value: number): void {
	const size = Math.abs(value);
	// With up to 15 digits there is just one shortest text, and many numbers have few digits behind the point.
	if (size >= 0.001 && size < 1e9) {
		const millionths = Math.round(size * 1e6);
		if (millionths / 1e6 === size) {
			if (value < 0) output.u8(45);
			writeScaled(output, digitsOf(millionths, 80), 6, false);
			return;
		}
	}
	output.text(float64Text(value));
}

function nonFinite(value: number): string {
	return Number.isNaN(value) ? "nan" : value > 0 ? "inf" : "-inf";
}

const single = new Float32Array(1);
const singleBits = new Uint32Array(single.buffer);
const powersOfTen = [1, 10, 100, 1000, 10000, 100000, 1000000];

/** Like {@link float64Text} for a number of 32 bits. */
export function float32Text(value: number): string {
	const size = Math.abs(value);
	if (size >= 0.001 && size < 8388608) {
		// The product is exact, so the first power that brings the number back gives its shortest text.
		if (Number.isInteger(value)) return String(value);
		single[0] = value;
		if ((singleBits[0]! & 0x7fffff) !== 0) {
			for (let i = 1; i < powersOfTen.length; i++) {
				const scaled = size * powersOfTen[i]!;
				const whole = Math.floor(scaled);
				const rest = scaled - whole;
				if (rest === 0.5) break;
				const shortest = (rest < 0.5 ? whole : whole + 1) / powersOfTen[i]!;
				if (Math.fround(shortest) === size) return value < 0 ? `-${shortest}` : String(shortest);
			}
		}
	}
	if (value === 0) return Object.is(value, -0) ? "-0" : "0";
	if (!Number.isFinite(value)) return nonFinite(value);
	const shortest = shortestSingle(size);
	const text = String(shortest).replace("e+", "e");
	return value < 0 ? `-${text}` : text;
}

/** The number with the fewest digits that becomes `value` when it is rounded to 32 bits, and among those the nearest one. */
function shortestSingle(value: number): number {
	single[0] = value;
	const powerOfTwo = (singleBits[0]! & 0x7fffff) === 0;
	for (let precision = value < 1.2e-38 ? 1 : 6; precision < 9; precision++) {
		let text = value.toPrecision(precision);
		// Halfway between two candidates the even one is taken.
		const longer = value.toExponential(precision);
		if (longer[precision + (precision > 0 ? 1 : 0)] === "5" && Number(longer) === value) {
			const [mantissa, exponent] = longer.split("e") as [string, string];
			const kept = mantissa.slice(0, -1);
			if ("02468.".includes(kept.at(-1) === "." ? kept.at(-2)! : kept.at(-1)!)) text = `${kept}e${exponent}`;
		}
		const nearest = Number(text);
		if (Math.fround(nearest) === value) return nearest;
		if (powerOfTwo) {
			// Below a power of two the numbers are closer to each other, so one that is farther away above may do.
			const step = 10 ** (Math.floor(Math.log10(value)) - precision + 1);
			const above = Number((nearest + step).toPrecision(precision));
			if (nearest < value && Math.fround(above) === value) return above;
		}
	}
	return Number(value.toPrecision(9));
}
