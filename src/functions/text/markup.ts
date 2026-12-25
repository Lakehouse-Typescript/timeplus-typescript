/** Texts in HTML and XML: `extract_text_from_html`, `encode_xml_component` and `decode_xml_component`. */
import { bytesToString, stringToBytes } from "../../common/bstr.ts";
import { DbError } from "../../common/errors.ts";
import { findByte } from "../../common/search.ts";
import { writeUtf8 } from "../../common/utf8.ts";
import { register } from "../core/define.ts";
import { illegalType } from "../function.ts";
import { TextWriter, textsOf, textToText } from "./texts.ts";

type Convert = (chars: Uint8Array, start: number, end: number, writer: TextWriter) => void;

const convertAll =
	(convert: Convert) =>
	(column: Parameters<typeof textsOf>[0]): ReturnType<TextWriter["finish"]> => {
		const { chars, offsets } = textsOf(column);
		const rows = offsets.length - 1;
		const writer = new TextWriter(rows, offsets[rows]! - offsets[0]!);
		for (let row = 0; row < rows; row++) {
			convert(chars, offsets[row]!, offsets[row + 1]!, writer);
			writer.endRow();
		}
		return writer.finish();
	};

const entities: readonly [name: string, letter: string][] = [
	["lt", "<"],
	["amp", "&"],
	["gt", ">"],
	["quot", '"'],
	["apos", "'"],
];
const encoded: (Uint8Array | undefined)[] = Array.from({ length: 256 });
for (const [name, letter] of entities) encoded[letter.charCodeAt(0)] = stringToBytes(`&${name};`);
const codeOfEntity = new Map(entities.map(([name, letter]) => [name, letter.charCodeAt(0)]));

const encodeXml: Convert = (chars, start, end, writer) => {
	let copied = start;
	for (let at = start; at < end; at++) {
		const entity = encoded[chars[at]!];
		if (!entity) continue;
		writer.add(chars, copied, at);
		writer.add(entity);
		copied = at + 1;
	}
	writer.add(chars, copied, end);
};

const placeOrEnd = (chars: Uint8Array, byte: number, from: number, end: number): number => {
	const at = findByte(chars, byte, from, end);
	return at < 0 ? end : at;
};

const AMPERSAND = 0x26;
const SEMICOLON = 0x3b;
const longestNumber = 8;

/** The character that an entity stands for, without `&` and `;`, or -1. */
function readEntity(entity: string): number {
	const known = codeOfEntity.get(entity);
	if (known !== undefined) return known;
	const match = /^#(?:(\d+)|[xX]([\da-fA-F]+))$/.exec(entity);
	if (!match) return -1;
	const code = match[1] === undefined ? Number.parseInt(match[2]!, 16) : Number(match[1]);
	return code <= 0x10ffff ? code : -1;
}

const decodeXml: Convert = (chars, start, end, writer) => {
	let copied = start;
	for (let at = placeOrEnd(chars, AMPERSAND, start, end); at < end; at = placeOrEnd(chars, AMPERSAND, at + 1, end)) {
		const longest = Math.min(at + 2 + longestNumber, end);
		const entityEnd = placeOrEnd(chars, SEMICOLON, at + 1, longest);
		const code = entityEnd === longest ? -1 : readEntity(bytesToString(chars, at + 1, entityEnd));
		if (code < 0) continue;
		writer.add(chars, copied, at);
		writer.reserve(4);
		writer.length = writeUtf8(writer.chars, writer.length, code);
		copied = entityEnd + 1;
	}
	writer.add(chars, copied, end);
};

register(
	textToText("encode_xml_component", convertAll(encodeXml), {
		onFixedString() {
			throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", "Function encode_xml cannot work with fixed_string argument");
		},
	}),
	textToText("decode_xml_component", convertAll(decodeXml), {
		onFixedString() {
			throw new DbError("ILLEGAL_TYPE_OF_ARGUMENT", "Function decode_xml_component cannot work with fixed_string argument");
		},
	}),
);

const LESS = 0x3c;
const GREATER = 0x3e;
const SPACE = 0x20;
const commentStart = stringToBytes("<!--");
const dataStart = stringToBytes("<![CDATA[");
/** Elements that are left out with all that is in them. */
const hiddenElements = ["script", "style"].map(stringToBytes);

const isSpace = (byte: number): boolean => byte === SPACE || (byte >= 9 && byte <= 13);

/** Whether a text begins at `at`; there has to be something behind it. */
function startsWith(chars: Uint8Array, at: number, end: number, prefix: Uint8Array): boolean {
	if (at + prefix.length >= end) return false;
	for (let i = 0; i < prefix.length; i++) if (chars[at + i] !== prefix[i]) return false;
	return true;
}

/** The place behind a comment whose content begins at `from`. */
function skipComment(chars: Uint8Array, from: number, end: number): number {
	let start = from;
	for (;;) {
		const at = placeOrEnd(chars, GREATER, start, end);
		// A comment without an end goes on to the last `>` in it.
		if (at === end) return start;
		const isEnd = at > start + 2 && chars[at - 1] === 0x2d && chars[at - 2] === 0x2d;
		start = at + 1;
		if (isEnd) return start;
	}
}

/** The place of the `>` that ends a CDATA section, or `end`. */
function findDataEnd(chars: Uint8Array, from: number, end: number): number {
	let at = placeOrEnd(chars, GREATER, from, end);
	while (at < end && !(chars[at - 1] === 0x5d && chars[at - 2] === 0x5d)) at = placeOrEnd(chars, GREATER, at + 1, end);
	return at;
}

/** The place behind an element of the given name that begins at `from`, or `from` if there is no such element. */
function skipElement(chars: Uint8Array, from: number, end: number, name: Uint8Array): number {
	if (!startsWith(chars, from + 1, end, name)) return from;
	const behindName = from + 1 + name.length;
	if (!isSpace(chars[behindName]!) && chars[behindName] !== GREATER) return from;
	const tagEnd = placeOrEnd(chars, GREATER, behindName, end);
	if (tagEnd === end) return behindName;
	let at = tagEnd + 1;
	for (;;) {
		at = placeOrEnd(chars, LESS, at, end);
		if (at + 1 >= end) return at;
		if (startsWith(chars, at, end, dataStart)) {
			const from = at + dataStart.length;
			const dataEnd = findDataEnd(chars, from, end);
			at = dataEnd < end ? dataEnd + 1 : from;
			continue;
		}
		at++;
		if (chars[at] !== 0x2f) continue;
		at++;
		if (!startsWith(chars, at, end, name)) continue;
		at += name.length;
		while (at < end && isSpace(chars[at]!)) at++;
		if (at >= end) return at;
		if (chars[at] === GREATER) return at + 1;
	}
}

/** Leaves out tags, comments, scripts and styles, and makes one space of white space. */
const extractText: Convert = (chars, start, end, writer) => {
	const first = writer.length;
	for (let at = start; at < end; ) {
		const needsSpace = writer.length > first && writer.chars[writer.length - 1] !== SPACE;
		while (at < end && isSpace(chars[at]!)) at++;
		const stop = placeOrEnd(chars, LESS, at, end);
		if (needsSpace && at < stop) writer.addByte(SPACE);
		while (at < stop) {
			const from = at;
			while (at < stop && !isSpace(chars[at]!)) at++;
			writer.add(chars, from, at);
			while (at < stop && isSpace(chars[at]!)) at++;
			if (at < stop) writer.addByte(SPACE);
		}
		if (startsWith(chars, at, end, commentStart)) at = skipComment(chars, at + commentStart.length, end);
		else if (startsWith(chars, at, end, dataStart)) {
			at += dataStart.length;
			const dataEnd = findDataEnd(chars, at, end);
			if (dataEnd === end) continue;
			writer.add(chars, at, dataEnd - 2);
			at = dataEnd + 1;
		} else if (at < end) {
			const before = at;
			for (const name of hiddenElements) {
				at = skipElement(chars, at, end, name);
				if (at > before) break;
			}
			if (at === before) at = Math.min(placeOrEnd(chars, GREATER, at, end) + 1, end);
		}
	}
};

register(
	textToText("extract_text_from_html", convertAll(extractText), {
		dynamicResult: undefined,
		returnType([arg]) {
			if (arg!.type.id !== "string") illegalType({ name: "extract_text_from_html" }, arg!.type);
			return arg!.type;
		},
	}),
);
