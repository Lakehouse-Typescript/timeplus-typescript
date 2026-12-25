import { base64Length, encodeBase64 } from "../../../common/base64.ts";
import { ByteWriter } from "../../../common/bytes.ts";
import { writeDateTimeText } from "../../../common/date-text.ts";
import { DbError } from "../../../common/errors.ts";
import type { TimeZone } from "../../../common/time-zone.ts";
import { BsonCursor, BsonError, kindName, kinds } from "../../../connectors/mongodb/bson.ts";
import { formatFloat } from "../../../parser/quoting.ts";
import { writeJsonString } from "../../../serialization/write-text.ts";

/** Texts for values of MongoDB, which can be of any kind in any row. Documents and arrays become JSON. */

const hex = (bytes: Uint8Array, start: number, end: number): string =>
	Array.from(bytes.subarray(start, end), (byte) => byte.toString(16).padStart(2, "0")).join("");

/** Six digits behind the point, whatever the number. */
function fixedText(value: number): string {
	if (!Number.isFinite(value)) return formatFloat(value);
	return Math.abs(value) < 1e21 ? (Object.is(value, -0) ? "-0.000000" : value.toFixed(6)) : `${BigInt(value)}.000000`;
}

/** A decimal number of 128 bits as the standard IEEE 754-2008 has it: a sign, 14 bits of an exponent and up to 34 digits. */
export function decimalText(view: DataView, at: number): string {
	const low = view.getBigUint64(at, true);
	const high = view.getBigUint64(at + 8, true);
	const sign = high >> 63n === 1n ? "-" : "";
	const kind = Number((high >> 58n) & 31n);
	if (kind === 30) return `${sign}Infinity`;
	if (kind === 31) return "NaN";
	// The other way to write a number has more digits than are allowed, which counts as zero.
	const isLarge = kind >= 24;
	const exponent = Number((high >> (isLarge ? 47n : 49n)) & 0x3fffn) - 6176;
	const digits = ((high & 0x1ffffffffffffn) << 64n) | low;
	const text = isLarge || digits >= 10n ** 34n ? "0" : String(digits);
	const first = exponent + text.length - 1;
	if (exponent > 0 || first < -6) {
		const rest = text.length > 1 ? `.${text.slice(1)}` : "";
		return `${sign}${text[0]}${rest}E${first < 0 ? "" : "+"}${first}`;
	}
	if (exponent === 0) return sign + text;
	const padded = text.padStart(1 - exponent, "0");
	return `${sign}${padded.slice(0, exponent)}.${padded.slice(exponent)}`;
}

/** What MongoDB's own library says when a symbol is taken for a string. */
const noString = (): BsonError => new BsonError("expected element type k_string");

export class TextMaker {
	readonly #zone: TimeZone;
	readonly #output = new ByteWriter();

	constructor(zone: TimeZone) {
		this.#zone = zone;
	}

	/** The text, which is there until the next call. */
	get output(): ByteWriter {
		return this.#output;
	}

	#seconds({ kind, view, start }: BsonCursor): number {
		// A timestamp counts seconds in its higher half.
		return kind === kinds.timestamp ? view.getUint32(start + 4, true) : Math.trunc(Number(view.getBigInt64(start, true)) / 1000);
	}

	/** Everything but strings and bytes, which need no other text than they have. */
	write(cursor: BsonCursor): void {
		const output = this.#output;
		const { kind, bytes, view, start } = cursor;
		output.clear();
		switch (kind) {
			case kinds.oid:
				output.text(hex(bytes, start, start + 12));
				break;
			case kinds.bool:
				output.text(bytes[start] !== 0 ? "true" : "false");
				break;
			case kinds.int32:
				output.text(String(cursor.number));
				break;
			case kinds.int64:
				output.text(String(view.getBigInt64(start, true)));
				break;
			case kinds.double:
				output.text(fixedText(cursor.number));
				break;
			case kinds.decimal128:
				output.text(decimalText(view, start));
				break;
			case kinds.date:
			case kinds.timestamp:
				writeDateTimeText(output, this.#seconds(cursor), this.#zone);
				break;
			case kinds.document:
			case kinds.array:
			case kinds.regex:
			case kinds.dbpointer:
				this.#json(cursor);
				break;
			case kinds.symbol:
				throw noString();
			case kinds.undefined:
				output.text("undefined");
				break;
			default:
				throw new DbError("NOT_IMPLEMENTED", `BSON type ${kindName(kind)} is unserializable.`);
		}
	}

	#jsonText(text: string): void {
		this.#output.u8(34);
		this.#output.text(text);
		this.#output.u8(34);
	}

	#json(cursor: BsonCursor): void {
		const output = this.#output;
		const { kind, bytes, view, start, end } = cursor;
		switch (kind) {
			case kinds.string:
				writeJsonString(output, bytes, start + 4, end - 1, true);
				break;
			case kinds.symbol:
				throw noString();
			case kinds.oid:
				this.#jsonText(hex(bytes, start, start + 12));
				break;
			case kinds.binary:
				output.u8(34);
				output.reserve(base64Length(end - start - 5));
				output.length = encodeBase64(bytes, start + 5, end, output.bytes, output.length);
				output.u8(34);
				break;
			case kinds.bool:
				output.text(bytes[start] !== 0 ? "true" : "false");
				break;
			case kinds.int32:
				output.text(String(cursor.number));
				break;
			case kinds.int64:
				output.text(String(view.getBigInt64(start, true)));
				break;
			case kinds.double: {
				const text = formatFloat(cursor.number).replace(/\.$/, "");
				if (Number.isFinite(cursor.number)) output.text(text);
				else this.#jsonText(text);
				break;
			}
			case kinds.date:
			case kinds.timestamp:
				output.u8(34);
				writeDateTimeText(output, this.#seconds(cursor), this.#zone);
				output.u8(34);
				break;
			case kinds.document:
			case kinds.array:
				this.#jsonList(cursor);
				break;
			case kinds.regex: {
				const middle = bytes.indexOf(0, start);
				this.#jsonPair(bytes, start, middle, bytes, middle + 1, end - 1);
				break;
			}
			case kinds.dbpointer: {
				const id = new ByteWriter();
				id.text(hex(bytes, end - 12, end));
				this.#jsonPair(id.bytes, 0, id.length, bytes, start + 4, end - 13);
				break;
			}
			case kinds.null:
				output.text("null");
				break;
			default:
				throw new DbError("NOT_IMPLEMENTED", `Serialization BSON type '${kindName(kind)}' is not supported`);
		}
	}

	#jsonPair(name: Uint8Array, nameStart: number, nameEnd: number, value: Uint8Array, start: number, end: number): void {
		const output = this.#output;
		output.u8(123);
		writeJsonString(output, name, nameStart, nameEnd, true);
		output.u8(58);
		writeJsonString(output, value, start, end, true);
		output.u8(125);
	}

	#jsonList({ kind, bytes, view, start }: BsonCursor): void {
		const output = this.#output;
		const isArray = kind === kinds.array;
		const inner = new BsonCursor().open(bytes, view, start);
		output.u8(isArray ? 91 : 123);
		for (let isFirst = true; inner.next(); isFirst = false) {
			if (!isFirst) output.u8(44);
			if (!isArray) {
				writeJsonString(output, bytes, inner.nameStart, inner.nameEnd, true);
				output.u8(58);
			}
			this.#json(inner);
		}
		output.u8(isArray ? 93 : 125);
	}
}
