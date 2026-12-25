/** What our own code says about types. */
import { decodeUtf8, encodeUtf8 } from "../src/common/bstr.ts";
import { DbError } from "../src/common/errors.ts";
import { parseType } from "../src/types/index.ts";
import { subcolumnsOf } from "../src/types/subcolumns.ts";

/** The full name of a type, or the code and the text of the error. */
export function typeNameHere(text: string): string {
	try {
		return decodeUtf8(parseType(encodeUtf8(text)).name);
	} catch (error) {
		if (!(error instanceof DbError)) throw error;
		return `${error.code} ${decodeUtf8(error.message).replace(/\.+$/, "")}`;
	}
}

export function subcolumnsHere(text: string): string {
	return subcolumnsOf(parseType(text))
		.map(({ name, type }) => `c.${name} ${type.name}`)
		.join("; ");
}
