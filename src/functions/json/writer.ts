import type { ByteWriter } from "../../common/bytes.ts";
import { type JsonDocument, JsonKind } from "../../serialization/json-document.ts";
import { writeBigInteger, writeInteger } from "../../serialization/write-text.ts";
import { plainDouble, pointedDouble } from "./grisu.ts";

/** The two JSON parsers write doubles and control characters differently. */
export interface JsonStyle {
	readonly double: (value: number) => string;
	readonly hex: string;
}

export const strictStyle: JsonStyle = { double: pointedDouble, hex: "0123456789abcdef" };
export const tolerantStyle: JsonStyle = { double: plainDouble, hex: "0123456789ABCDEF" };

const shortEscapes: Readonly<Record<number, string>> = { 8: "\\b", 9: "\\t", 10: "\\n", 12: "\\f", 13: "\\r", 34: '\\"', 92: "\\\\" };

/** Writes the string with this number as text in quotes. */
export function writeText(output: ByteWriter, document: JsonDocument, at: number, { hex }: JsonStyle): void {
	const { bytes, start, end } = document.bytes(at);
	output.u8(34);
	let from = start;
	for (let i = start; i < end; i++) {
		const byte = bytes[i]!;
		if (byte >= 32 && byte !== 34 && byte !== 92) continue;
		if (i > from) output.append(bytes.subarray(from, i));
		output.text(shortEscapes[byte] ?? `\\u00${byte < 16 ? 0 : 1}${hex[byte & 15]}`);
		from = i + 1;
	}
	if (end > from) output.append(bytes.subarray(from, end));
	output.u8(34);
}

/** Writes a value as one of the two parsers does. */
export function writeValue(output: ByteWriter, document: JsonDocument, at: number, style: JsonStyle): void {
	const kind = document.kind(at);
	switch (kind) {
		case JsonKind.null:
			output.text("null");
			break;
		case JsonKind.true:
			output.text("true");
			break;
		case JsonKind.false:
			output.text("false");
			break;
		case JsonKind.int:
		case JsonKind.uint: {
			const value = document.integer(at);
			if (typeof value === "number") writeInteger(output, value);
			else writeBigInteger(output, value);
			break;
		}
		case JsonKind.double:
			output.text(style.double(document.number(at)));
			break;
		case JsonKind.string:
			writeText(output, document, at, style);
			break;
		default: {
			const isObject = kind === JsonKind.object;
			output.u8(isObject ? 123 : 91);
			for (let i = at + 1, end = document.next(at); i < end; i = document.next(i)) {
				if (i > at + 1) output.u8(44);
				if (isObject) {
					writeText(output, document, i++, style);
					output.u8(58);
				}
				writeValue(output, document, i, style);
			}
			output.u8(isObject ? 125 : 93);
		}
	}
}
