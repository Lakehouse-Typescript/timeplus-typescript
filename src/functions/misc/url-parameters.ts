/** Functions for the parameters of links, their levels, and the `%` form of bytes. */
import { ColumnArray, type ColumnString } from "../../columns/index.ts";
import { DbError } from "../../common/errors.ts";
import { Finder } from "../../common/search.ts";
import { ArrayType, types } from "../../types/index.ts";
import { type ArgumentDescription, checkArguments } from "../arguments.ts";
import { dataOf, register } from "../core/define.ts";
import { type FunctionDefinition, illegalType } from "../function.ts";
import { TextWriter, textsOf } from "../text/texts.ts";
import { findEither, linkToText } from "./urls.ts";

const HASH = 35;
const PERCENT = 37;
const AMPERSAND = 38;
const PLUS = 43;
const SLASH = 47;
const COLON = 58;
const EQUALS = 61;
const QUESTION_MARK = 63;

const startsParameter = (byte: number | undefined) => byte === QUESTION_MARK || byte === HASH || byte === AMPERSAND;

/** Finds the value of a parameter; the texts end at a byte 0 as in C if nothing else ends them. */
register({
	name: "extract_url_parameter",
	arity: 2,
	constantArguments: [1],
	dynamicResult: types.string,
	returnType(args) {
		for (const { type } of args) if (type.id !== "string") illegalType({ name: "extract_url_parameter" }, type);
		return types.string;
	},
	execute([link, name], _type, rows) {
		const { chars, offsets, step } = textsOf(link!.column);
		const wanted = parameterFinder(textsOf(name!.column), 0);
		const out = new TextWriter(rows, chars.length >> 2);
		for (let row = 0; row < rows; row++) {
			const end = offsets[row * step + 1]!;
			const from = findEither(chars, offsets[row * step]!, end, QUESTION_MARK, HASH) + 1;
			let value = from < end ? wanted.find(chars, from, end) : -1;
			while (value >= 0 && !startsParameter(chars[value - 1])) value = wanted.find(chars, value + wanted.size, end);
			if (value >= 0) {
				value += wanted.size;
				const next = findEither(chars, value, end, AMPERSAND, HASH);
				out.add(chars, value, next < end ? next : findEither(chars, value, end, 0));
			}
			out.endRow();
		}
		return out.finish();
	},
});

interface ParameterFinder {
	readonly size: number;
	/** The place of `name=` in `[from, end)`, or -1. */
	find(chars: Uint8Array, from: number, end: number): number;
}

function parameterFinder({ chars, offsets }: { chars: Uint8Array; offsets: Uint32Array }, row: number): ParameterFinder {
	const name = chars.subarray(offsets[row]!, offsets[row + 1]!);
	const pattern = new Uint8Array(name.length + 1);
	pattern.set(name);
	pattern[name.length] = EQUALS;
	const finder = new Finder(pattern);
	return { size: pattern.length, find: (chars, from, end) => finder.find(chars, from, end) };
}

/**
 * Takes a parameter out of the text in `[0, length)` and gives the new length. The last byte of the text is not looked at, and only the first
 * place counts where the name stands.
 */
function cutParameter(text: Uint8Array, length: number, wanted: ParameterFinder): number {
	const last = length - 1;
	const from = findEither(text, 0, last, QUESTION_MARK, HASH) + 1;
	if (from >= last) return length;
	let start = wanted.find(text, from, last);
	if (start < 0 || !startsParameter(text[start - 1])) return length;
	let end = start + wanted.size;
	while (end < length && text[end] !== 0 && text[end] !== AMPERSAND && text[end] !== HASH) end++;
	if (end < length && text[end] === AMPERSAND) end++;
	else if (text[start - 1] === AMPERSAND) start--;
	text.copyWithin(start, end, length);
	return length - (end - start);
}

register({
	name: "cut_url_parameter",
	arity: 2,
	constantArguments: [1],
	dynamicResult: types.string,
	returnType([link, names]) {
		if (link!.type.id !== "string") illegalType({ name: "cut_url_parameter" }, link!.type);
		if (names!.type.id !== "string" && !(names!.type instanceof ArrayType)) illegalType({ name: "cut_url_parameter" }, names!.type);
		return types.string;
	},
	execute([link, names], _type, rows) {
		const nameData = dataOf(names!.column);
		const nameTexts = nameData instanceof ColumnArray ? nameData.data : nameData;
		if (nameData instanceof ColumnArray && nameTexts.size > 0 && (names!.type as ArrayType).nested.id !== "string") {
			throw new DbError("ILLEGAL_COLUMN", "Second argument of function cut_url_parameter must be constant array of strings");
		}
		const wanted =
			nameTexts.size > 0 ? Array.from({ length: nameTexts.size }, (_, i) => parameterFinder(nameTexts as ColumnString, i)) : [];
		const { chars, offsets, step } = textsOf(link!.column);
		const out = new TextWriter(rows, step * chars.length);
		let text = new Uint8Array(256);
		for (let row = 0; row < rows; row++) {
			const start = offsets[row * step]!;
			let length = offsets[row * step + 1]! - start;
			if (text.length < length) text = new Uint8Array(2 * length);
			text.set(chars.subarray(start, start + length));
			for (const parameter of wanted) length = cutParameter(text, length, parameter);
			out.add(text, 0, length);
			out.endRow();
		}
		return out.finish();
	},
});

const link: ArgumentDescription = { name: "URL", expected: "String", accepts: ({ id }) => id === "string" };

/** Calls `add` for every piece of a link. */
type Cutter = (chars: Uint8Array, start: number, end: number, add: (start: number, end: number) => void) => void;

function linkToTexts(name: string, cut: Cutter): FunctionDefinition {
	return {
		name,
		arity: 1,
		returnType(args) {
			checkArguments(name, args, [link]);
			return new ArrayType(types.string);
		},
		execute([arg], _type, rows) {
			const { chars, offsets, step } = textsOf(arg!.column);
			const ends = new Uint32Array(rows + 1);
			const starts: number[] = [];
			const stops: number[] = [];
			const add = (start: number, end: number) => {
				starts.push(start);
				stops.push(end);
			};
			for (let row = 0; row < rows; row++) {
				cut(chars, offsets[row * step]!, offsets[row * step + 1]!, add);
				ends[row + 1] = starts.length;
			}
			const pieces = new TextWriter(starts.length, chars.length);
			for (let i = 0; i < starts.length; i++) {
				pieces.add(chars, starts[i]!, stops[i]!);
				pieces.endRow();
			}
			return new ColumnArray(ends, pieces.finish());
		},
	};
}

/** Where the name of a parameter ends that begins at `at`, and where it begins, as a question mark starts it anew. */
function readName(chars: Uint8Array, at: number, end: number): { start: number; next: number } {
	let start = at;
	for (let next = at; next < end; next++) {
		const byte = chars[next];
		if (byte === QUESTION_MARK) start = next + 1;
		else if (byte === EQUALS || byte === AMPERSAND || byte === HASH) return { start, next };
	}
	return { start, next: end };
}

const firstParameter = (chars: Uint8Array, start: number, end: number) => findEither(chars, start, end, QUESTION_MARK, HASH) + 1;

register(
	/** `name=value`, or `name` alone unless it is the last. */
	linkToTexts("extract_url_parameters", (chars, start, end, add) => {
		let at = firstParameter(chars, start, end);
		while (at < end) {
			const { start: from, next } = readName(chars, at, end);
			if (next === end) return;
			const stop = chars[next] === EQUALS ? findEither(chars, next + 1, end, AMPERSAND, HASH) : next;
			add(from, stop);
			at = stop + 1;
		}
	}),
	linkToTexts("extract_url_parameter_names", (chars, start, end, add) => {
		let at = firstParameter(chars, start, end);
		while (at < end) {
			const { start: from, next } = readName(chars, at, end);
			if (next === end) return;
			add(from, next);
			at = findEither(chars, next, end, AMPERSAND, HASH) + 1;
		}
	}),
	linkToTexts("url_hierarchy", (chars, start, end, add) => {
		const host = findHost(chars, start, end);
		if (host < 0) {
			if (start < end) add(start, end);
			return;
		}
		const path = findSeparator(chars, host, end);
		add(start, Math.min(path + 1, end));
		addLevels(chars, start, path + 1, end, add);
	}),
	linkToTexts("url_path_hierarchy", (chars, start, end, add) => {
		const host = findHost(chars, start, end);
		if (host < 0) return;
		const path = findSeparator(chars, host, end);
		addLevels(chars, path, path + 1, end, add);
	}),
);

const isSeparator = (byte: number | undefined) => byte === SLASH || byte === QUESTION_MARK || byte === HASH;

function findSeparator(chars: Uint8Array, from: number, end: number): number {
	let at = from;
	while (at < end && !isSeparator(chars[at])) at++;
	return at;
}

/** The place behind `scheme://`, or -1. The letters a and z and the digits 0 and 9 do not count as parts of a scheme in Proton. */
function findHost(chars: Uint8Array, start: number, end: number): number {
	let at = start;
	while (at < end && ((chars[at]! > 97 && chars[at]! < 122) || (chars[at]! > 48 && chars[at]! < 57))) at++;
	const isLink = at > start && at + 3 < end && chars[at] === COLON && chars[at + 1] === SLASH && chars[at + 2] === SLASH;
	return isLink ? at + 3 : -1;
}

/** Adds `[start, …)` up to and with every separator behind `from`. Several in a row count as one. */
function addLevels(chars: Uint8Array, start: number, from: number, end: number, add: (start: number, end: number) => void): void {
	let at = from;
	while (at < end) {
		while (at < end && isSeparator(chars[at])) at++;
		if (at >= end) return;
		at = Math.min(findSeparator(chars, at, end) + 1, end);
		add(start, at);
	}
}

const HEX = new TextEncoder().encode("0123456789ABCDEF");
const staysPlain = Uint8Array.from({ length: 256 }, (_, byte) => (/[0-9A-Za-z\-_.~]/.test(String.fromCharCode(byte)) ? 1 : 0));

/** The number for a hexadecimal digit, or -1. */
function digitOf(byte: number | undefined): number {
	if (byte === undefined) return -1;
	if (byte >= 48 && byte <= 57) return byte - 48;
	const letter = byte | 32;
	return letter >= 97 && letter <= 102 ? letter - 87 : -1;
}

/** Bytes above 127 become `%` and two digits like all others; Proton reads digits from behind its table for them. */
function encode(chars: Uint8Array, start: number, end: number, out: TextWriter, plusForSpace: boolean): void {
	out.reserve(3 * (end - start));
	const target = out.chars;
	let o = out.length;
	for (let i = start; i < end; i++) {
		const byte = chars[i]!;
		if (staysPlain[byte] === 1) target[o++] = byte;
		else if (byte === 32 && plusForSpace) target[o++] = PLUS;
		else {
			target[o++] = PERCENT;
			target[o++] = HEX[byte >> 4]!;
			target[o++] = HEX[byte & 15]!;
		}
	}
	out.length = o;
}

function decode(chars: Uint8Array, start: number, end: number, out: TextWriter, spaceForPlus: boolean): void {
	out.reserve(end - start);
	const target = out.chars;
	let o = out.length;
	for (let i = start; i < end; i++) {
		const byte = chars[i]!;
		if (byte === PLUS && spaceForPlus) target[o++] = 32;
		else if (byte !== PERCENT) target[o++] = byte;
		else {
			const high = i + 1 < end ? digitOf(chars[i + 1]) : -1;
			const low = i + 2 < end ? digitOf(chars[i + 2]) : -1;
			if (high >= 0 && low >= 0) target[o++] = high * 16 + low;
			// Without two digits all three bytes stay as they are.
			else for (let k = i; k < Math.min(i + 3, end); k++) target[o++] = chars[k]!;
			i += 2;
		}
	}
	out.length = o;
}

for (const [name, change, plus] of [
	["encode_url_component", encode, false],
	["encode_url_form_component", encode, true],
	["decode_url_component", decode, false],
	["decode_url_form_component", decode, true],
] as const) {
	register(
		linkToText(name, (column) => {
			const { chars, offsets, size } = dataOf(column) as ColumnString;
			const out = new TextWriter(size, offsets[size]! - offsets[0]!);
			for (let row = 0; row < size; row++) {
				change(chars, offsets[row]!, offsets[row + 1]!, out, plus);
				out.endRow();
			}
			return out.finish();
		}),
	);
}
