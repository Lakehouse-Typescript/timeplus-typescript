import { type ByteString, bytesToString } from "../../common/bstr.ts";
import type { AvroDecoder } from "./decoder.ts";
import { avroError } from "./errors.ts";
import { showNumber } from "./json.ts";
import { type AvroNode, resolved } from "./schema.ts";

/** Writes values of Avro as JSON, in the form that the library for Avro gives them. */

const escapeByte = (letter: string): string => `\\u${letter.charCodeAt(0).toString(16).padStart(4, "0")}`;
const letters: Readonly<Record<string, string>> = {
	"\b": "\\b",
	"\f": "\\f",
	"\n": "\\n",
	"\r": "\\r",
	"\t": "\\t",
	"\\": "\\\\",
	'"': '\\"',
	"/": "\\/",
};

/** Letters outside of ASCII are given by their number, of which only 16 bits are kept. */
function showText(text: ByteString): ByteString {
	const shown = text.replace(/[^ !#-.0-[\]-~\x80-\xff]|[\x80-\xff]+/g, (part) => {
		if (part < "\x80") return letters[part] ?? escapeByte(part);
		let found = "";
		for (let at = 0; at < part.length; ) {
			const first = part.charCodeAt(at++);
			const more = first < 0xc0 ? 0 : first < 0xe0 ? 1 : first < 0xf0 ? 2 : first < 0xf8 ? 3 : 0;
			let code = first & (0x3f >> more);
			for (let i = 0; i < more; i++) code = (code << 6) | ((part.charCodeAt(at + i) || 0) & 0x3f);
			for (let i = 0; i < more; i++) if ((part.charCodeAt(at++) & 0xc0) !== 0x80) throw avroError("Invalid UTF-8 sequence");
			if (more === 0) throw avroError("Invalid UTF-8 sequence");
			found += `\\u${(code & 0xffff).toString(16).padStart(4, "0")}`;
		}
		return found;
	});
	return `"${shown}"`;
}

const showBinary = (bytes: ByteString): ByteString =>
	`"${bytes.replace(/[^ !#-.0-[\]-~]/g, (letter) => letters[letter] ?? escapeByte(letter))}"`;

const showReal = (value: number, digits: number): ByteString => (Number.isFinite(value) ? showNumber(value, digits) : `"${value}"`);

/** The name of a branch of a union. */
const branchName = ({ name, type }: AvroNode): ByteString => name?.full ?? type;

/** Reads the parts of an array or a map. */
function showItems(decoder: AvroDecoder, showItem: () => ByteString): ByteString {
	const shown: ByteString[] = [];
	for (let count = decoder.items(); count > 0; count = decoder.items()) for (let i = 0; i < count; i++) shown.push(showItem());
	return shown.join(",");
}

/** Reads a value and gives it as JSON. */
export function showValue(node: AvroNode, decoder: AvroDecoder): ByteString {
	const { leaves, names } = node;
	const textAt = (start: number): ByteString => bytesToString(decoder.bytes, start, decoder.position);
	switch (node.type) {
		case "null":
			return "null";
		case "boolean":
			return String(decoder.bool());
		case "int":
			return String(decoder.int());
		case "long":
			decoder.long();
			return String((BigInt(decoder.high) << 32n) | BigInt(decoder.low >>> 0));
		case "float":
			return showReal(decoder.float(), 9);
		case "double":
			return showReal(decoder.double(), 17);
		case "string":
			return showText(textAt(decoder.text()));
		case "bytes":
			return showBinary(textAt(decoder.text()));
		case "fixed":
			return showBinary(textAt(decoder.fixed(node.size)));
		case "enum": {
			const index = decoder.index();
			if (index >= names.length) throw avroError(`Size max value. Upper bound: ${names.length} found ${index}`);
			return showText(names[index]!);
		}
		case "union": {
			const branch = leaves[decoder.index()];
			if (!branch) throw avroError("Not that many branches");
			const value = showValue(branch, decoder);
			return branch.type === "null" ? value : `{${showText(branchName(branch))}:${value}}`;
		}
		case "record":
			return `{${leaves.map((leaf, i) => `${showText(names[i]!)}:${showValue(leaf, decoder)}`).join(",")}}`;
		case "array":
			return `[${showItems(decoder, () => showValue(leaves[0]!, decoder))}]`;
		case "map":
			return `{${showItems(decoder, () => `${showText(textAt(decoder.text()))}:${showValue(leaves[1]!, decoder)}`)}}`;
		case "symbolic":
			return showValue(resolved(node), decoder);
	}
}
