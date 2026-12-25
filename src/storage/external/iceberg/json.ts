import { type ByteString, encodeUtf8, stringToBytes } from "../../../common/bstr.ts";
import { SystemError } from "../../../common/errors.ts";

/** JSON with numbers of 64 bits, and with texts that are byte strings. */

/** Numbers of more than 15 digits stay as they are, as texts. */
export function parseJson(bytes: Uint8Array | ByteString): unknown {
	const text = new TextDecoder().decode(typeof bytes === "string" ? stringToBytes(bytes) : bytes);
	const exact = text.replace(/("(?:[^"\\]|\\.)*")|-?\d{16,}(?![\d.eE])/gs, (all, quoted?: string) => quoted ?? `"${all}"`);
	try {
		return JSON.parse(exact, (_, value: unknown) => (typeof value === "string" ? encodeUtf8(value) : value));
	} catch {
		throw new SystemError(0, "JSON Exception: JSON parser error.");
	}
}

/** Each bigint is written as a number. */
export const writeJson = (value: unknown): ByteString =>
	JSON.stringify(value, (_, one: unknown) => (typeof one === "bigint" ? `\u0001${one}` : one)).replace(/"\\u0001(-?\d+)"/g, "$1");
