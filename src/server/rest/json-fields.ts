import { bytesToString } from "../../common/bstr.ts";
import { SystemError } from "../../common/errors.ts";

/** Something is wrong with the text. The message is for the client. */
export class JsonFieldError extends Error {}

const MAX_DEPTH = 100;
const [QUOTE, BACKSLASH, COMMA] = [0x22, 0x5c, 0x2c];
const numberPart = /[-+.0-9eE]/;

/**
 * Finds the values of the fields of an object without reading them, since only one is wanted that can be very long. The texts of errors
 * are those of Proton, and it is just as careless with what stands in place of a value.
 */
export class JsonFields {
	readonly #bytes: Uint8Array;

	constructor(bytes: Uint8Array) {
		this.#bytes = bytes;
		if (bytes.length === 0) throw new SystemError(0, "SimpleJSONException: JSON: begin >= end.");
	}

	#skipSpace(at: number): number {
		const bytes = this.#bytes;
		while (at < bytes.length && (bytes[at] === 0x20 || (bytes[at]! >= 9 && bytes[at]! <= 13))) at++;
		return at;
	}

	#char(at: number): string {
		if (at >= this.#bytes.length) throw new JsonFieldError("JSON: unexpected end of data.");
		return String.fromCharCode(this.#bytes[at]!);
	}

	#skipString(start: number): number {
		const bytes = this.#bytes;
		if (this.#char(start) !== '"') throw new JsonFieldError(`JSON: expected ", got ${this.#char(start)}`);
		const near = bytes.indexOf(QUOTE, start + 1);
		if (near >= 0 && bytes[near - 1] !== BACKSLASH) return near + 1;
		let at = start + 1;
		while (at < bytes.length && bytes[at] !== QUOTE) at += bytes[at] === BACKSLASH ? 2 : 1;
		this.#char(at);
		return at + 1;
	}

	/** Goes over what stands between brackets. */
	#skipList(start: number, end: "]" | "}", skipItem: (at: number) => number): number {
		let at = start + 1;
		if (this.#char(at) === end) return at + 1;
		for (;;) {
			at = this.#skipSpace(skipItem(at));
			const next = this.#char(at);
			if (next === end) return at + 1;
			if (next !== ",") throw new JsonFieldError(`JSON: expected one of ',${end}', got ${next}`);
			at++;
		}
	}

	/** Gives the places where the name ends, and where the value starts and ends. */
	#field(start: number, depth: number): { name: number; nameEnd: number; value: number; end: number } {
		const name = this.#skipSpace(start);
		const nameEnd = this.#skipString(name);
		const colon = this.#skipSpace(nameEnd);
		if (this.#char(colon) !== ":") throw new JsonFieldError("JSON: expected :.");
		const value = this.#skipSpace(colon + 1);
		return { name, nameEnd, value, end: this.#skipValue(value, depth + 1) };
	}

	#skipValue(start: number, depth = 0): number {
		if (depth > MAX_DEPTH) throw new JsonFieldError("JSON: too deep.");
		const at = this.#skipSpace(start);
		const first = this.#char(at);
		switch (first) {
			case "{":
				return this.#skipList(at, "}", (item) => this.#field(item, depth).end);
			case "[":
				return this.#skipList(at, "]", (item) => this.#skipValue(item, depth + 1));
			case '"':
				return this.#skipString(at);
			case "t":
			case "n":
				return at + 4;
			case "f":
				return at + 5;
		}
		if (first !== "-" && (first < "0" || first > "9")) {
			throw new JsonFieldError(`JSON: unexpected char ${first}, expected one of '{[tfn-0123456789"'`);
		}
		let end = at + 1;
		while (end < this.#bytes.length && numberPart.test(this.#char(end))) end++;
		return end;
	}

	/** The bytes of all values by the names of their fields. If a name is there twice the first one counts. */
	read(): ReadonlyMap<string, Uint8Array> {
		const bytes = this.#bytes;
		const start = this.#skipSpace(0);
		const fields = new Map<string, Uint8Array>();
		if (this.#char(start) !== "{") {
			this.#skipValue(start);
			throw new JsonFieldError("JSON: not array or object when calling begin() method.");
		}
		for (let at = this.#skipSpace(start + 1); this.#char(at) !== "}"; ) {
			const { name, nameEnd, value, end } = this.#field(at, 0);
			const text = bytesToString(bytes, name + 1, nameEnd - 1);
			if (!fields.has(text)) fields.set(text, bytes.subarray(value, end));
			at = this.#skipSpace(end);
			if (bytes[at] === COMMA) at = this.#skipSpace(at + 1);
			else if (this.#char(at) !== "}") throw new JsonFieldError(`JSON: expected one of ',}', got ${this.#char(at)}`);
		}
		return fields;
	}
}
